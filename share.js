// WattWindow zero-backend shareable household plan link.
// Encodes the active preset, tariff sliders, carbon weight, and schedule
// source into a compact, validated URL hash (#home=...). Pure functions are
// exported for unit testing; DOM wiring is guarded so the module is importable
// in Node. Zero external URLs. Zero Math.random().
//
// Hash format: #home=p:<preset>&k:<peak>&o:<offpeak>&l:<lambda>&s:<source>
// Strict key whitelist: p, k, o, l, s. Anything else rejects the whole hash.
// All numeric values are range-clamped. Parsing never touches Object.prototype.

import { PRESETS, PRESET_ORDER } from './src/engine/presets.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const HASH_PREFIX = '#home=';
const VALID_KEYS = new Set(['p', 'k', 'o', 'l', 's']);
const VALID_SOURCES = new Set(['oracle', 'ml']);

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

// ---------------------------------------------------------------------------
// Pure encoding/decoding (no DOM, fully unit-testable)
// ---------------------------------------------------------------------------

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

// Encode a plan state into the compact hash payload (without the #home= prefix).
// state: { presetId, peakPrice, offpeakPrice, lambda, scheduleSource }
// Returns a string like "p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle".
export function encodePlanHash(state) {
  const presetId = PRESETS[state.presetId] ? state.presetId : PRESET_ORDER[0];
  const peak = clamp(isFiniteNumber(state.peakPrice) ? state.peakPrice : 0.32, PEAK_MIN, PEAK_MAX);
  const offpeak = clamp(isFiniteNumber(state.offpeakPrice) ? state.offpeakPrice : 0.08, OFFPEAK_MIN, OFFPEAK_MAX);
  const lambda = clamp(isFiniteNumber(state.lambda) ? state.lambda : 0, LAMBDA_MIN, LAMBDA_MAX);
  const source = VALID_SOURCES.has(state.scheduleSource) ? state.scheduleSource : 'oracle';

  // Round to 2 decimal places for compact, stable encoding.
  const pk = peak.toFixed(2);
  const op = offpeak.toFixed(2);
  const lm = lambda.toFixed(2);

  return `p:${presetId}&k:${pk}&o:${op}&l:${lm}&s:${source}`;
}

// Decode and validate a hash payload string (the part after #home=).
// Returns a frozen, null-prototype state object on success, or null if the
// hash is malformed, hostile, or contains any unknown key. Never throws.
// The returned object has a null prototype so parsed keys can never pollute
// Object.prototype even if a blocked key somehow slipped through.
export function decodePlanHash(payload) {
  try {
    if (typeof payload !== 'string' || payload.length === 0) return null;
    if (payload.length > 512) return null; // compact hash, reject absurdly long input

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
      if (value.length === 0 || value.length > 64) return null;
      seen.add(key);
      raw[key] = value;
    }

    // All five keys are required for a complete plan.
    if (seen.size !== 5) return null;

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

    // Build the result on a null-prototype object, then freeze.
    const result = Object.create(null);
    result.presetId = presetId;
    result.peakPrice = clamp(peak, PEAK_MIN, PEAK_MAX);
    result.offpeakPrice = clamp(offpeak, OFFPEAK_MIN, OFFPEAK_MAX);
    result.lambda = clamp(lambda, LAMBDA_MIN, LAMBDA_MAX);
    result.scheduleSource = scheduleSource;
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
  // renders preset buttons, sliders, and radios; we read their current values
  // rather than reaching into the app's module-scoped state.
  function readStateFromDom() {
    const activePreset = document.querySelector('.preset-btn.active');
    const presetId = activePreset ? activePreset.getAttribute('data-preset') : PRESET_ORDER[0];

    const peakSlider = document.getElementById('peak-price-slider');
    const offpeakSlider = document.getElementById('offpeak-price-slider');
    const lambdaSlider = document.getElementById('lambda-slider');
    const sourceRadio = document.querySelector('input[name="schedule-source"]:checked');

    return {
      presetId: presetId || PRESET_ORDER[0],
      peakPrice: peakSlider ? parseFloat(peakSlider.value) : 0.32,
      offpeakPrice: offpeakSlider ? parseFloat(offpeakSlider.value) : 0.08,
      lambda: lambdaSlider ? parseFloat(lambdaSlider.value) : 0,
      scheduleSource: sourceRadio ? sourceRadio.value : 'oracle',
    };
  }

  // Apply a decoded plan state to the live DOM by driving the same controls
  // the user would. This triggers the app's existing event handlers, so the
  // internal state, charts, and telemetry all update exactly as if the user
  // had made the changes manually. No internal app state is mutated directly.
  function applyStateToDom(state) {
    // 1. Select the preset (click drives selectPreset in the app).
    const presetBtn = document.querySelector(`.preset-btn[data-preset="${state.presetId}"]`);
    if (presetBtn) presetBtn.click();

    // 2. Set tariff sliders and dispatch input events.
    const peakSlider = document.getElementById('peak-price-slider');
    if (peakSlider) {
      peakSlider.value = String(state.peakPrice);
      peakSlider.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const offpeakSlider = document.getElementById('offpeak-price-slider');
    if (offpeakSlider) {
      offpeakSlider.value = String(state.offpeakPrice);
      offpeakSlider.dispatchEvent(new Event('input', { bubbles: true }));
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
