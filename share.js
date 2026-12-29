// WattWindow zero-backend shareable household plan link.
// Encodes the active preset, tariff sliders, carbon weight, schedule
// source, and edited appliance placements into a compact, validated URL
// hash (#home=...). Pure functions are exported for unit testing; DOM
// wiring is guarded so the module is importable in Node. Zero external
// URLs. Zero Math.random().
//
// Hash format: #home=p:<preset>&k:<peak>&o:<offpeak>&l:<lambda>&s:<source>&t:<tmode>&pl:<placements>
// Strict key whitelist: p, k, o, l, s, pl, t. Anything else rejects the whole hash.
// All numeric values are range-clamped. Parsing never touches Object.prototype.
//
// The t key encodes the tariff mode: 'n' = native (sliders at preset defaults,
// no override applied; recipient keeps the exact native tariff), 'c' = custom
// (slider override active; recipient applies the encoded k/o values).
// Legacy hashes without t decode as 'c' for backward compatibility.
//
// Placements encoding (pl key, optional for backward compatibility):
//   <appId>.<hour>:<power>,<hour>:<power>,...;<appId>.<hour>:<power>,...
// Only non-zero hours are listed. Appliances separated by ';', hour:power
// pairs separated by ',', appId separated from pairs by '.'.
// Example: ev.0:7.2,1:7.2,2:7.2;dishwasher.12:1.5;laundry.10:1,11:1

import { PRESETS, PRESET_ORDER, APPLIANCES } from './src/engine/presets.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HASH_PREFIX = '#home=';
const VALID_KEYS = new Set(['p', 'k', 'o', 'l', 's', 'pl', 't']);
const VALID_SOURCES = new Set(['oracle', 'ml']);
const VALID_APP_IDS = new Set(APPLIANCES.map((a) => a.id));
const VALID_TARIFF_MODES = new Set(['n', 'c']);

// Per-appliance rated power lookup for placement validation.
// Block appliances must draw exactly their rated powerKW on every active hour.
// Splittable appliances (EV) may draw anything up to maxKW per hour.
const APPLIANCE_BY_ID = new Map(APPLIANCES.map((a) => [a.id, a]));
const POWER_TOLERANCE = 1e-6;

// Slider ranges mirror index.html input min/max attributes.
const PEAK_MIN = 0.10;
const PEAK_MAX = 0.50;
const OFFPEAK_MIN = 0.04;
const OFFPEAK_MAX = 0.20;
const LAMBDA_MIN = 0;
const LAMBDA_MAX = 2.5;

// Keys that must never be accepted, even if they look like valid identifiers.
// Defense in depth against prototype pollution via crafted hashes.
const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

// Maximum power draw for any appliance hour (EV max is 7.2 kW).
const MAX_POWER_KW = 7.2;

// ---------------------------------------------------------------------------
// Pure encoding/decoding (no DOM, fully unit-testable)
// ---------------------------------------------------------------------------

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

// ---------------------------------------------------------------------------
// Placement encoding/decoding
// ---------------------------------------------------------------------------

// Encode placements object into compact string.
// placements: { ev: [24 numbers], dishwasher: [24], ... }
// Returns string like "ev.0:7.2,1:7.2;dishwasher.12:1.5" or "" if empty.
export function encodePlacements(placements) {
  if (!placements || typeof placements !== 'object') return '';
  const parts = [];
  for (const app of APPLIANCES) {
    const arr = placements[app.id];
    if (!Array.isArray(arr) || arr.length !== 24) continue;
    const pairs = [];
    for (let h = 0; h < 24; h++) {
      const v = arr[h];
      if (typeof v === 'number' && Number.isFinite(v) && v > 1e-6) {
        const clamped = Math.min(v, MAX_POWER_KW);
        // Use up to 2 decimal places, strip trailing zeros
        const powerStr = clamped.toFixed(2).replace(/\.?0+$/, '');
        pairs.push(`${h}:${powerStr}`);
      }
    }
    if (pairs.length > 0) {
      parts.push(`${app.id}.${pairs.join(',')}`);
    }
  }
  return parts.join(';');
}

// Decode placements string into placements object.
// Returns null-prototype object with 24-element arrays per appliance, or null
// if the string is malformed. Missing appliances get all-zero arrays.
// Never throws.
export function decodePlacements(str) {
  try {
    if (typeof str !== 'string' || str.length === 0) return null;
    if (str.length > 2048) return null;

    const result = Object.create(null);
    for (const app of APPLIANCES) {
      result[app.id] = new Array(24).fill(0);
    }

    const appParts = str.split(';');
    if (appParts.length > APPLIANCES.length) return null;

    // Track seen appliance IDs across ALL groups so a crafted link cannot
    // repeat an appliance (e.g. "ev.0:7.2;ev.0:7.2") to overwrite hours
    // silently. Each appliance may appear at most once.
    const seenApps = new Set();

    for (const appPart of appParts) {
      if (appPart.length === 0) return null;
      const dotIdx = appPart.indexOf('.');
      if (dotIdx <= 0) return null;
      const appId = appPart.slice(0, dotIdx);
      const pairsStr = appPart.slice(dotIdx + 1);

      if (!VALID_APP_IDS.has(appId)) return null;
      if (seenApps.has(appId)) return null; // duplicate appliance group
      seenApps.add(appId);
      if (pairsStr.length === 0) return null;

      const app = APPLIANCE_BY_ID.get(appId);
      const pairs = pairsStr.split(',');
      if (pairs.length > 24) return null;

      const seenHours = new Set();
      for (const pair of pairs) {
        const colonIdx = pair.indexOf(':');
        if (colonIdx <= 0) return null;
        const hourStr = pair.slice(0, colonIdx);
        const powerStr = pair.slice(colonIdx + 1);

        const hour = Number(hourStr);
        if (!Number.isInteger(hour) || hour < 0 || hour > 23) return null;
        if (seenHours.has(hour)) return null;
        seenHours.add(hour);

        const power = Number(powerStr);
        if (!isFiniteNumber(power) || power <= 0 || power > MAX_POWER_KW) return null;

        // Validate power against the appliance's real rated draw. Block
        // appliances must draw exactly their rated powerKW on every active
        // hour; splittable appliances (EV) may draw up to maxKW. This prevents
        // crafted links from faking a lower bill with impossible loads
        // (e.g. a 4 kW water heater drawn at 0.01 kW).
        if (app.type === 'block') {
          if (Math.abs(power - app.powerKW) > POWER_TOLERANCE) return null;
        } else if (app.type === 'splittable') {
          if (power > app.maxKW + POWER_TOLERANCE) return null;
        }

        result[appId][hour] = power;
      }
    }

    return result;
  } catch {
    return null;
  }
}

// Encode a plan state into the compact hash payload (without the #home= prefix).
// state: { presetId, peakPrice, offpeakPrice, lambda, scheduleSource, tariffMode?, placements? }
// tariffMode: 'native' | 'custom' (defaults to 'custom' for backward compatibility).
// Returns a string like "p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle&t:n&pl:ev.0:7.2,...".
export function encodePlanHash(state) {
  const presetId = PRESETS[state.presetId] ? state.presetId : PRESET_ORDER[0];
  const peak = clamp(isFiniteNumber(state.peakPrice) ? state.peakPrice : 0.32, PEAK_MIN, PEAK_MAX);
  const offpeak = clamp(isFiniteNumber(state.offpeakPrice) ? state.offpeakPrice : 0.08, OFFPEAK_MIN, OFFPEAK_MAX);
  const lambda = clamp(isFiniteNumber(state.lambda) ? state.lambda : 0, LAMBDA_MIN, LAMBDA_MAX);
  const source = VALID_SOURCES.has(state.scheduleSource) ? state.scheduleSource : 'oracle';
  const tariffMode = state.tariffMode === 'native' ? 'n' : 'c';

  // Round to 2 decimal places for compact, stable encoding.
  const pk = peak.toFixed(2);
  const op = offpeak.toFixed(2);
  const lm = lambda.toFixed(2);

  let payload = `p:${presetId}&k:${pk}&o:${op}&l:${lm}&s:${source}&t:${tariffMode}`;

  // Optionally include edited placements (backward compatible: old hashes
  // without pl still decode fine, placements default to null).
  if (state.placements) {
    const pl = encodePlacements(state.placements);
    if (pl.length > 0) {
      payload += `&pl:${pl}`;
    }
  }

  return payload;
}

// Decode and validate a hash payload string (the part after #home=).
// Returns a frozen, null-prototype state object on success, or null if the
// hash is malformed, hostile, or contains any unknown key. Never throws.
// The returned object has a null prototype so parsed keys can never pollute
// Object.prototype even if a blocked key somehow slipped through.
export function decodePlanHash(payload) {
  try {
    if (typeof payload !== 'string' || payload.length === 0) return null;
    if (payload.length > 4096) return null; // compact hash, reject absurdly long input

    const pairs = payload.split('&');
    if (pairs.length === 0 || pairs.length > 8) return null;

    // Null-prototype object: zero prototype pollution surface.
    const raw = Object.create(null);
    const seen = new Set();

    for (const pair of pairs) {
      const colonIdx = pair.indexOf(':');
      if (colonIdx <= 0) return null; // missing key or missing colon
      const key = pair.slice(0, colonIdx);
      const value = pair.slice(colonIdx + 1);

      if (BLOCKED_KEYS.has(key)) return null;
      if (!VALID_KEYS.has(key)) return null; // strict whitelist
      if (seen.has(key)) return null; // duplicate key
      if (value.length === 0) return null;
      // The pl key can be longer than other values (encodes up to 5 appliances
      // x 24 hours). Other keys stay compact.
      const maxLen = key === 'pl' ? 2048 : 64;
      if (value.length > maxLen) return null;
      seen.add(key);
      raw[key] = value;
    }

    // All five core keys are required for a complete plan. pl is optional.
    const requiredKeys = ['p', 'k', 'o', 'l', 's'];
    for (const k of requiredKeys) {
      if (!seen.has(k)) return null;
    }

    // Validate preset id.
    const presetId = raw.p;
    if (!PRESETS[presetId] || !PRESET_ORDER.includes(presetId)) return null;

    // Validate and clamp numeric fields. Reject NaN, Infinity, non-numeric.
    const peak = Number(raw.k);
    if (!isFiniteNumber(peak)) return null;
    const offpeak = Number(raw.o);
    if (!isFiniteNumber(offpeak)) return null;
    const lambda = Number(raw.l);
    if (!isFiniteNumber(lambda)) return null;

    // Validate schedule source.
    const scheduleSource = raw.s;
    if (!VALID_SOURCES.has(scheduleSource)) return null;

    // Validate tariff mode. Legacy hashes without t default to 'custom'
    // (the pre-R3 behavior: sliders always drive applyTariffOverride).
    let tariffMode = 'custom';
    if (seen.has('t')) {
      const t = raw.t;
      if (!VALID_TARIFF_MODES.has(t)) return null;
      tariffMode = t === 'n' ? 'native' : 'custom';
    }

    // Decode optional placements.
    let placements = null;
    if (seen.has('pl')) {
      placements = decodePlacements(raw.pl);
      if (placements === null) return null; // malformed placements reject the whole hash
    }

    // Build the result on a null-prototype object, then freeze.
    const result = Object.create(null);
    result.presetId = presetId;
    result.peakPrice = clamp(peak, PEAK_MIN, PEAK_MAX);
    result.offpeakPrice = clamp(offpeak, OFFPEAK_MIN, OFFPEAK_MAX);
    result.lambda = clamp(lambda, LAMBDA_MIN, LAMBDA_MAX);
    result.scheduleSource = scheduleSource;
    result.tariffMode = tariffMode;
    result.placements = placements;
    return Object.freeze(result);
  } catch {
    // Graceful silent dismissal: any unexpected parse error returns null.
    return null;
  }
}

// Extract and decode the #home= hash from a full location.hash string.
// Returns the validated state object or null. Never throws, never logs.
export function parseLocationHash(locationHash) {
  if (typeof locationHash !== 'string') return null;
  if (!locationHash.startsWith(HASH_PREFIX)) return null;
  return decodePlanHash(locationHash.slice(HASH_PREFIX.length));
}

// Build a full shareable URL for a given plan state and base URL.
export function buildShareUrl(state, baseUrl) {
  const payload = encodePlanHash(state);
  // Strip any existing hash from the base, then append ours.
  const base = String(baseUrl).split('#')[0];
  return `${base}${HASH_PREFIX}${payload}`;
}

// ---------------------------------------------------------------------------
// DOM wiring (browser only; guarded for Node import)
// ---------------------------------------------------------------------------

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  // Read the current plan state from the live DOM. The main app (src/app.js)
  // renders preset buttons, sliders, radios, and the schedule grid; we read
  // their current values rather than reaching into the app's module-scoped
  // state. Placements are read from data-power attributes on grid cells.
  function readStateFromDom() {
    const activePreset = document.querySelector('.preset-btn.active');
    const presetId = activePreset ? activePreset.getAttribute('data-preset') : PRESET_ORDER[0];

    const peakSlider = document.getElementById('peak-price-slider');
    const offpeakSlider = document.getElementById('offpeak-price-slider');
    const lambdaSlider = document.getElementById('lambda-slider');
    const sourceRadio = document.querySelector('input[name="schedule-source"]:checked');

    // Tariff mode: app.js sets data-tariff-mode on <body> to 'native' when
    // the tariff is the untouched preset (customTariff === null) and 'custom'
    // when a slider override is active. This lets the recipient distinguish
    // "sliders happen to be at preset defaults" from "user moved a slider".
    const tariffModeAttr = document.body ? document.body.getAttribute('data-tariff-mode') : null;
    const tariffMode = tariffModeAttr === 'custom' ? 'custom' : 'native';

    // Read placements from grid cells' data-power attributes.
    const placements = Object.create(null);
    for (const app of APPLIANCES) {
      placements[app.id] = new Array(24).fill(0);
    }
    const cells = document.querySelectorAll('.grid-cell.has-block[data-app][data-hour][data-power]');
    for (const cell of cells) {
      const appId = cell.getAttribute('data-app');
      const hour = parseInt(cell.getAttribute('data-hour'), 10);
      const power = parseFloat(cell.getAttribute('data-power'));
      if (VALID_APP_IDS.has(appId) && Number.isInteger(hour) && hour >= 0 && hour < 24 && isFiniteNumber(power) && power > 0) {
        placements[appId][hour] = power;
      }
    }

    return {
      presetId: presetId || PRESET_ORDER[0],
      peakPrice: peakSlider ? parseFloat(peakSlider.value) : 0.32,
      offpeakPrice: offpeakSlider ? parseFloat(offpeakSlider.value) : 0.08,
      lambda: lambdaSlider ? parseFloat(lambdaSlider.value) : 0,
      scheduleSource: sourceRadio ? sourceRadio.value : 'oracle',
      tariffMode,
      placements,
    };
  }

  // Apply a decoded plan state to the live DOM by driving the same controls
  // the user would. This triggers the app's existing event handlers, so the
  // internal state, charts, and telemetry all update exactly as if the user
  // had made the changes manually. No internal app state is mutated directly.
  // Placements are applied via a custom event that app.js listens for.
  function applyStateToDom(state) {
    // 1. Select the preset (click drives selectPreset in the app).
    const presetBtn = document.querySelector(`.preset-btn[data-preset="${state.presetId}"]`);
    if (presetBtn) presetBtn.click();

    // 2. Set tariff sliders. When tariffMode is 'native', the preset click
    // already positioned the sliders at the native defaults and the app's
    // customTariff is null. We update slider positions and labels directly
    // WITHOUT dispatching 'input' events, so applyTariffOverride is never
    // triggered and the native tariff survives the round-trip intact.
    // When tariffMode is 'custom' (or legacy hashes without t), we dispatch
    // 'input' events exactly as before so the override is applied.
    const isNative = state.tariffMode === 'native';
    const peakSlider = document.getElementById('peak-price-slider');
    if (peakSlider) {
      peakSlider.value = String(state.peakPrice);
      if (isNative) {
        const label = document.getElementById('peak-price-value');
        if (label) label.textContent = state.peakPrice.toFixed(2);
      } else {
        peakSlider.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
    const offpeakSlider = document.getElementById('offpeak-price-slider');
    if (offpeakSlider) {
      offpeakSlider.value = String(state.offpeakPrice);
      if (isNative) {
        const label = document.getElementById('offpeak-price-value');
        if (label) label.textContent = state.offpeakPrice.toFixed(2);
      } else {
        offpeakSlider.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }

    // 3. Set lambda slider and dispatch input event.
    const lambdaSlider = document.getElementById('lambda-slider');
    if (lambdaSlider) {
      lambdaSlider.value = String(state.lambda);
      lambdaSlider.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // 4. Set schedule source radio and dispatch change event.
    const radio = document.querySelector(`input[name="schedule-source"][value="${state.scheduleSource}"]`);
    if (radio && !radio.checked) {
      radio.checked = true;
      radio.dispatchEvent(new Event('change', { bubbles: true }));
    }

    // 5. Apply placements via custom event (app.js validates and applies).
    // Must happen after preset/sliders so the dataset is ready.
    // Uses setTimeout(0) rather than requestAnimationFrame because rAF does
    // not fire in background/headless tabs, which would silently drop the
    // placements on shared-link boot in automated audits.
    if (state.placements) {
      setTimeout(() => {
        window.dispatchEvent(
          new CustomEvent('wattwindow:apply-placements', {
            detail: { placements: state.placements },
          })
        );
      }, 0);
    }
  }

  // Copy text to the clipboard with a legacy fallback for non-secure contexts.
  function copyToClipboard(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text);
    }
    // Fallback: temporary textarea + execCommand.
    return new Promise((resolve, reject) => {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'absolute';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (ok) resolve();
        else reject(new Error('execCommand copy failed'));
      } catch (err) {
        reject(err);
      }
    });
  }

  function wireShareButton() {
    const btn = document.getElementById('copy-plan-link-btn');
    if (!btn) return;
    const originalLabel = btn.textContent;
    btn.addEventListener('click', () => {
      const state = readStateFromDom();
      const url = buildShareUrl(state, window.location.href);
      copyToClipboard(url)
        .then(() => {
          btn.textContent = 'Copied!';
          setTimeout(() => {
            btn.textContent = originalLabel;
          }, 2000);
        })
        .catch(() => {
          // Silent failure: button label unchanged, no console noise.
          btn.textContent = 'Copy failed';
          setTimeout(() => {
            btn.textContent = originalLabel;
          }, 2000);
        });
    });
  }

  function bootFromHash() {
    // Graceful silent dismissal: a malformed or hostile hash is ignored
    // without any console output. The app boots with default state.
    const decoded = parseLocationHash(window.location.hash);
    if (decoded) {
      applyStateToDom(decoded);
    }
  }

  // Module scripts execute after the document is parsed and after src/app.js
  // (which is listed first), so the app DOM is already initialized here.
  bootFromHash();
  wireShareButton();
}
