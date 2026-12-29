// WattWindow test suite: shareable plan link (#home= hash) and print shift card.
// Covers: encode/decode round-trip across all presets and slider ranges,
// malformed/hostile hash rejection (prototype pollution, unknown keys, NaN,
// Infinity, huge numbers), print shift card content accuracy, and zero diff
// in core src/ engine files and LICENSE (SHA-256 pinned). app.js is pinned
// to its v7 hash (modified for the storage attribution comparator and the
// Pareto frontier explorer); all core engine files remain byte-identical.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import {
  encodePlanHash,
  decodePlanHash,
  parseLocationHash,
  buildShareUrl,
  encodePlacements,
  decodePlacements,
} from '../share.js';
import { buildShiftCardModel, findRunWindows } from '../print-card.js';
import { buildDataset, PRESETS, PRESET_ORDER } from '../src/engine/presets.js';
import { optimize, evaluateBaseline } from '../src/engine/optimizer.js';
import { computeParetoFrontier } from '../src/engine/pareto.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ---------------------------------------------------------------------------
// SHA-256 pinned hashes of src/ and LICENSE.
// Core engine files (constraints, export, ml-forecast, optimizer, presets,
// verdict) and LICENSE are pinned (zero diff required). optimizer.js is
// pinned to its post-Finding-3 hash after a comment-only solveFlows doc
// correction; no engine math or numerical output changed.
// app.js is pinned to its v10.1 hash (intentionally modified for the storage
// attribution comparator UI, the Pareto frontier explorer, the grid-event
// resilience simulator, the forecast uncertainty sensitivity panel, the R2
// negative-delta display fixes, the v10 preset-switch placements reset, the
// disclosed balanced-weight sensitivity evaluation, the crossover-
// spanning Pareto grid rendering, and the v10.1 P3-1 base-unscheduled
// disclosure note in the sensitivity panel). app.js was re-pinned for v11
// (Grid Shock and Outage Comparator wiring); engine files are unchanged.
// app.js was re-pinned for the judge-polish branch (data-power attributes
// on grid cells for share link placement round-trip, plus the
// wattwindow:apply-placements custom event listener); engine files unchanged.
// app.js was re-pinned for the R2 sticky-verdict fix (syncHeaderHeight
// measures the sticky header into the --header-h CSS variable so the verdict
// strip pins below it); engine files unchanged.
// app.js was re-pinned for the R3 review fixes (data-tariff-mode attribute
// for native/custom tariff share-link parity, over-cap EV merge prevention
// in drag/keyboard handlers, syncHeaderHeight removal after the verdict
// strip became static); engine files unchanged.
// ---------------------------------------------------------------------------

const PINNED_HASHES = {
  'src/app.js': '4dc9c67ae7c83f92c4d75aa50769d977bea0f59d2b502c84013663acdae6c309',
  'src/engine/constraints.js': '07222e8d8b6899f40fa3e6ee2295c5d5916c820c200df6bc74d153d91c438e47',
  'src/engine/export.js': '208e388e0caf01c488f6a057a5b73f6c4d16853a70e14735b8071bb66a247503',
  'src/engine/ml-forecast.js': '4b5c68f1dcb9565309bd9f741a3ec196d59c9204a3452152721b89649add7c31',
  'src/engine/optimizer.js': '6d044f1b8a3220ea37af46edfeb67c71bfeaa92960775da13efd1e82777ec83c',
  'src/engine/presets.js': 'a115ec53de7e0248669a8f82acef4f3f778cb0ae931594f6632a0a23850bdc24',
  'src/engine/verdict.js': '0e494c5e8550fae5cafcd9e43465448872d3874a54a48ba8f22f3e09f5ba6aa4',
  'LICENSE': '7c232d96fe3f7589c3b4830806743f1da9194ee0ea10ba34d8bab022e7052939',
};

function sha256File(relPath) {
  const content = readFileSync(join(ROOT, relPath));
  return createHash('sha256').update(content).digest('hex');
}

// ---------------------------------------------------------------------------
// Zero diff in src/ and LICENSE
// ---------------------------------------------------------------------------

describe('zero diff: src/ and LICENSE pinned hashes', () => {
  for (const [relPath, expectedHash] of Object.entries(PINNED_HASHES)) {
    test(`${relPath} SHA-256 matches pinned hash`, () => {
      const actual = sha256File(relPath);
      assert.equal(actual, expectedHash, `${relPath} was modified; pinned files must have zero diff`);
    });
  }
});

// ---------------------------------------------------------------------------
// encodePlanHash / decodePlanHash round-trip
// ---------------------------------------------------------------------------

describe('plan hash encode/decode round-trip', () => {
  const testStates = [];
  for (const presetId of PRESET_ORDER) {
    for (const peak of [0.10, 0.32, 0.50]) {
      for (const offpeak of [0.04, 0.08, 0.20]) {
        for (const lambda of [0, 0.5, 1, 2.5]) {
          for (const source of ['oracle', 'ml']) {
            testStates.push({ presetId, peakPrice: peak, offpeakPrice: offpeak, lambda, scheduleSource: source });
          }
        }
      }
    }
  }

  test('round-trip across all presets and slider extremes', () => {
    for (const state of testStates) {
      const encoded = encodePlanHash(state);
      const decoded = decodePlanHash(encoded);
      assert.ok(decoded, `decode failed for ${encoded}`);
      assert.equal(decoded.presetId, state.presetId);
      assert.equal(decoded.peakPrice, state.peakPrice);
      assert.equal(decoded.offpeakPrice, state.offpeakPrice);
      assert.equal(decoded.lambda, state.lambda);
      assert.equal(decoded.scheduleSource, state.scheduleSource);
    }
  });

  test('encode produces compact deterministic output', () => {
    const state = { presetId: 'winter_weekday', peakPrice: 0.32, offpeakPrice: 0.08, lambda: 0, scheduleSource: 'oracle' };
    const a = encodePlanHash(state);
    const b = encodePlanHash(state);
    assert.equal(a, b, 'encoding is deterministic');
    assert.equal(a, 'p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle&t:c');
  });

  test('encode clamps out-of-range values', () => {
    const state = { presetId: 'winter_weekday', peakPrice: 99, offpeakPrice: -5, lambda: 7, scheduleSource: 'oracle' };
    const decoded = decodePlanHash(encodePlanHash(state));
    assert.ok(decoded);
    assert.equal(decoded.peakPrice, 0.50, 'peak clamped to max');
    assert.equal(decoded.offpeakPrice, 0.04, 'offpeak clamped to min');
    assert.equal(decoded.lambda, 2.5, 'lambda clamped to max');
  });

  test('encode falls back to defaults for invalid input', () => {
    const decoded = decodePlanHash(encodePlanHash({ presetId: 'nonexistent', peakPrice: NaN, offpeakPrice: undefined, lambda: null, scheduleSource: 'hacked' }));
    assert.ok(decoded);
    assert.equal(decoded.presetId, PRESET_ORDER[0]);
    assert.equal(decoded.scheduleSource, 'oracle');
  });

  test('decoded result has null prototype (zero pollution surface)', () => {
    const decoded = decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle');
    assert.ok(decoded);
    assert.equal(Object.getPrototypeOf(decoded), null);
    assert.ok(Object.isFrozen(decoded));
  });
});

// ---------------------------------------------------------------------------
// Placement encoding/decoding (pl key in share hash)
// ---------------------------------------------------------------------------

describe('encodePlacements / decodePlacements', () => {
  test('round-trip: optimized winter weekday placements', () => {
    const dataset = buildDataset('winter_weekday', {});
    const result = optimize(dataset);
    const placements = {
      ev: result.rows.map((r) => r.evKW),
      dishwasher: result.rows.map((r) => r.dishwasherKW),
      laundry: result.rows.map((r) => r.laundryKW),
      pool_pump: result.rows.map((r) => r.poolPumpKW),
      water_heater: result.rows.map((r) => r.waterHeaterKW),
    };
    const encoded = encodePlacements(placements);
    assert.ok(encoded.length > 0, 'encoded placements non-empty');
    const decoded = decodePlacements(encoded);
    assert.ok(decoded, 'decoded placements non-null');
    for (const appId of ['ev', 'dishwasher', 'laundry', 'pool_pump', 'water_heater']) {
      for (let h = 0; h < 24; h++) {
        assert.ok(
          Math.abs(decoded[appId][h] - placements[appId][h]) < 0.01,
          `${appId}[${h}]: expected ${placements[appId][h]}, got ${decoded[appId][h]}`
        );
      }
    }
  });

  test('round-trip: baseline placements across all presets', () => {
    for (const presetId of PRESET_ORDER) {
      const dataset = buildDataset(presetId, {});
      const baseline = evaluateBaseline(dataset);
      const placements = baseline.placements;
      const encoded = encodePlacements(placements);
      const decoded = decodePlacements(encoded);
      assert.ok(decoded, `decoded non-null for ${presetId}`);
      for (const appId of Object.keys(placements)) {
        for (let h = 0; h < 24; h++) {
          assert.ok(
            Math.abs(decoded[appId][h] - placements[appId][h]) < 0.01,
            `${presetId}/${appId}[${h}]: expected ${placements[appId][h]}, got ${decoded[appId][h]}`
          );
        }
      }
    }
  });

  test('empty placements encode to empty string', () => {
    const empty = {
      ev: new Array(24).fill(0),
      dishwasher: new Array(24).fill(0),
      laundry: new Array(24).fill(0),
      pool_pump: new Array(24).fill(0),
      water_heater: new Array(24).fill(0),
    };
    assert.equal(encodePlacements(empty), '');
  });

  test('null/undefined placements encode to empty string', () => {
    assert.equal(encodePlacements(null), '');
    assert.equal(encodePlacements(undefined), '');
    assert.equal(encodePlacements({}), '');
  });

  test('decode rejects malformed input', () => {
    assert.equal(decodePlacements(''), null);
    assert.equal(decodePlacements(null), null);
    assert.equal(decodePlacements(undefined), null);
    assert.equal(decodePlacements(42), null);
    // Unknown appliance id
    assert.equal(decodePlacements('unknown_app.0:1.0'), null);
    // Hour out of range
    assert.equal(decodePlacements('ev.24:7.2'), null);
    assert.equal(decodePlacements('ev.-1:7.2'), null);
    // Power out of range
    assert.equal(decodePlacements('ev.0:99'), null);
    assert.equal(decodePlacements('ev.0:-1'), null);
    assert.equal(decodePlacements('ev.0:0'), null);
    // Duplicate hour
    assert.equal(decodePlacements('ev.0:7.2,0:3.6'), null);
    // Missing colon
    assert.equal(decodePlacements('ev.0'), null);
    // Missing dot
    assert.equal(decodePlacements('ev0:7.2'), null);
    // Too many pairs
    const tooMany = 'ev.' + Array.from({ length: 25 }, (_, i) => `${i % 24}:1`).join(',');
    assert.equal(decodePlacements(tooMany), null);
  });

  test('decode fills missing appliances with zero arrays', () => {
    const decoded = decodePlacements('ev.0:7.2,1:7.2');
    assert.ok(decoded);
    assert.equal(decoded.ev[0], 7.2);
    assert.equal(decoded.ev[1], 7.2);
    assert.equal(decoded.ev[2], 0);
    assert.equal(decoded.dishwasher[0], 0);
    assert.equal(decoded.dishwasher.every((v) => v === 0), true);
  });

  test('decode result has null prototype', () => {
    const decoded = decodePlacements('ev.0:7.2');
    assert.ok(decoded);
    assert.equal(Object.getPrototypeOf(decoded), null);
  });

  test('power values are clamped to MAX_POWER_KW on encode', () => {
    const placements = {
      ev: new Array(24).fill(0),
      dishwasher: new Array(24).fill(0),
      laundry: new Array(24).fill(0),
      pool_pump: new Array(24).fill(0),
      water_heater: new Array(24).fill(0),
    };
    placements.ev[0] = 99; // exceeds max
    const encoded = encodePlacements(placements);
    const decoded = decodePlacements(encoded);
    assert.ok(decoded);
    assert.ok(decoded.ev[0] <= 7.2, 'power clamped to max');
  });
});

describe('plan hash with placements (pl key)', () => {
  test('round-trip with placements included', () => {
    const dataset = buildDataset('winter_weekday', {});
    const result = optimize(dataset);
    const state = {
      presetId: 'winter_weekday',
      peakPrice: 0.32,
      offpeakPrice: 0.08,
      lambda: 0,
      scheduleSource: 'oracle',
      placements: {
        ev: result.rows.map((r) => r.evKW),
        dishwasher: result.rows.map((r) => r.dishwasherKW),
        laundry: result.rows.map((r) => r.laundryKW),
        pool_pump: result.rows.map((r) => r.poolPumpKW),
        water_heater: result.rows.map((r) => r.waterHeaterKW),
      },
    };
    const encoded = encodePlanHash(state);
    assert.ok(encoded.includes('&pl:'), 'hash includes pl key');
    const decoded = decodePlanHash(encoded);
    assert.ok(decoded);
    assert.ok(decoded.placements, 'decoded has placements');
    assert.equal(decoded.presetId, state.presetId);
    assert.equal(decoded.peakPrice, state.peakPrice);
    // Verify placements round-trip
    for (const appId of Object.keys(state.placements)) {
      for (let h = 0; h < 24; h++) {
        assert.ok(
          Math.abs(decoded.placements[appId][h] - state.placements[appId][h]) < 0.01,
          `${appId}[${h}] mismatch`
        );
      }
    }
  });

  test('backward compatible: old hash without pl decodes with null placements', () => {
    const decoded = decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle');
    assert.ok(decoded);
    assert.equal(decoded.placements, null);
    assert.equal(decoded.presetId, 'winter_weekday');
  });

  test('malformed pl rejects the whole hash', () => {
    const decoded = decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle&pl:ev.99:7.2');
    assert.equal(decoded, null);
  });

  test('hostile pl key rejection', () => {
    assert.equal(decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle&__proto__:x'), null);
    assert.equal(decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle&pl:__proto__.0:1'), null);
  });

  test('encode without placements produces hash without pl key', () => {
    const state = { presetId: 'winter_weekday', peakPrice: 0.32, offpeakPrice: 0.08, lambda: 0, scheduleSource: 'oracle' };
    const encoded = encodePlanHash(state);
    assert.equal(encoded, 'p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle&t:c');
    assert.ok(!encoded.includes('&pl:'), 'no pl key when placements absent');
  });
});

// ---------------------------------------------------------------------------
// parseLocationHash
// ---------------------------------------------------------------------------

describe('parseLocationHash', () => {
  test('parses a valid #home= hash', () => {
    const result = parseLocationHash('#home=p:summer_heatwave&k:0.38&o:0.07&l:0.50&s:ml');
    assert.ok(result);
    assert.equal(result.presetId, 'summer_heatwave');
    assert.equal(result.peakPrice, 0.38);
    assert.equal(result.offpeakPrice, 0.07);
    assert.equal(result.lambda, 0.50);
    assert.equal(result.scheduleSource, 'ml');
  });

  test('returns null for non-#home= hashes', () => {
    assert.equal(parseLocationHash('#section-chart'), null);
    assert.equal(parseLocationHash('#main'), null);
    assert.equal(parseLocationHash(''), null);
    assert.equal(parseLocationHash('#'), null);
  });

  test('returns null for non-string input', () => {
    assert.equal(parseLocationHash(null), null);
    assert.equal(parseLocationHash(undefined), null);
    assert.equal(parseLocationHash(42), null);
  });
});

// ---------------------------------------------------------------------------
// buildShareUrl
// ---------------------------------------------------------------------------

describe('buildShareUrl', () => {
  test('builds a complete URL with #home= hash', () => {
    const state = { presetId: 'ev_road_trip', peakPrice: 0.32, offpeakPrice: 0.08, lambda: 0.25, scheduleSource: 'ml' };
    const url = buildShareUrl(state, 'https://aariv.xyz/wattwindow/');
    assert.ok(url.startsWith('https://aariv.xyz/wattwindow/#home='));
    assert.ok(url.includes('p:ev_road_trip'));
    assert.ok(url.includes('s:ml'));
  });

  test('strips existing hash from base URL', () => {
    const state = { presetId: 'winter_weekday', peakPrice: 0.32, offpeakPrice: 0.08, lambda: 0, scheduleSource: 'oracle' };
    const url = buildShareUrl(state, 'https://example.com/app/#old=hash');
    assert.ok(!url.includes('#old=hash'));
    assert.ok(url.includes('#home='));
    // Only one # in the result
    assert.equal(url.split('#').length, 2);
  });

  test('round-trip: buildShareUrl then parseLocationHash recovers state', () => {
    const state = { presetId: 'cloudy_low_solar', peakPrice: 0.30, offpeakPrice: 0.08, lambda: 0.75, scheduleSource: 'ml' };
    const url = buildShareUrl(state, 'https://example.com/');
    const hash = url.slice(url.indexOf('#'));
    const decoded = parseLocationHash(hash);
    assert.ok(decoded);
    assert.equal(decoded.presetId, state.presetId);
    assert.equal(decoded.peakPrice, state.peakPrice);
    assert.equal(decoded.offpeakPrice, state.offpeakPrice);
    assert.equal(decoded.lambda, state.lambda);
    assert.equal(decoded.scheduleSource, state.scheduleSource);
  });
});

// ---------------------------------------------------------------------------
// Hostile / malformed hash rejection
// ---------------------------------------------------------------------------

describe('hostile hash rejection', () => {
  const hostilePayloads = [
    // Prototype pollution attempts
    ['__proto__ injection as key', '__proto__:x&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    ['__proto__ as value', 'p:__proto__&k:0.32&o:0.08&l:0&s:oracle'],
    ['constructor key', 'constructor:x&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    ['prototype key', 'prototype:x&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    ['toString key', 'toString:x&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    ['valueOf key', 'valueOf:x&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    ['hasOwnProperty key', 'hasOwnProperty:x&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    // Unknown keys
    ['unknown key x', 'x:1&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    ['unknown key admin', 'admin:true&p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle'],
    ['unknown key debug', 'p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle&debug:1'],
    // NaN / Infinity / huge numbers
    ['NaN peak', 'p:winter_weekday&k:NaN&o:0.08&l:0&s:oracle'],
    ['NaN offpeak', 'p:winter_weekday&k:0.32&o:NaN&l:0&s:oracle'],
    ['NaN lambda', 'p:winter_weekday&k:0.32&o:0.08&l:NaN&s:oracle'],
    ['Infinity peak', 'p:winter_weekday&k:Infinity&o:0.08&l:0&s:oracle'],
    ['-Infinity lambda', 'p:winter_weekday&k:0.32&o:0.08&l:-Infinity&s:oracle'],
    ['huge number peak', 'p:winter_weekday&k:1e310&o:0.08&l:0&s:oracle'],
    ['huge number lambda overflow', 'p:winter_weekday&k:0.32&o:0.08&l:1e310&s:oracle'],
    ['huge number offpeak overflow', 'p:winter_weekday&k:0.32&o:1e310&l:0&s:oracle'],
    // Invalid preset
    ['unknown preset', 'p:hacked_preset&k:0.32&o:0.08&l:0&s:oracle'],
    ['empty preset', 'p:&k:0.32&o:0.08&l:0&s:oracle'],
    // Invalid schedule source
    ['invalid source', 'p:winter_weekday&k:0.32&o:0.08&l:0&s:hacked'],
    ['empty source', 'p:winter_weekday&k:0.32&o:0.08&l:0&s:'],
    // Structural attacks
    ['missing key', 'p:winter_weekday&k:0.32&o:0.08&l:0'],
    ['duplicate key', 'p:winter_weekday&p:summer_heatwave&k:0.32&o:0.08&l:0&s:oracle'],
    ['no colon', 'p&k:0.32&o:0.08&l:0&s:oracle'],
    ['empty pair', 'p:winter_weekday&&k:0.32&o:0.08&l:0&s:oracle'],
    ['empty string', ''],
    ['just ampersands', '&&&&'],
    ['too many pairs', 'p:a&k:1&o:2&l:3&s:oracle&x:1&y:2&z:3&w:4&v:5'],
    ['absurdly long', 'p:' + 'A'.repeat(600) + '&k:0.32&o:0.08&l:0&s:oracle'],
    ['script injection in preset', 'p:<script>alert(1)</script>&k:0.32&o:0.08&l:0&s:oracle'],
    ['SQL injection in preset', "p:'; DROP TABLE users;--&k:0.32&o:0.08&l:0&s:oracle"],
    ['null bytes', 'p:winter\x00weekday&k:0.32&o:0.08&l:0&s:oracle'],
  ];

  for (const [label, payload] of hostilePayloads) {
    test(`rejects: ${label}`, () => {
      const result = decodePlanHash(payload);
      assert.equal(result, null, `expected null for hostile payload: ${label}`);
    });
  }

  test('rejects non-string input', () => {
    assert.equal(decodePlanHash(null), null);
    assert.equal(decodePlanHash(undefined), null);
    assert.equal(decodePlanHash(42), null);
    assert.equal(decodePlanHash({}), null);
    assert.equal(decodePlanHash(['p:winter_weekday']), null);
  });

  test('decode never throws on any input', () => {
    const inputs = [null, undefined, '', 'x', '{}', '[]', 0, -1, NaN, Infinity, {}, [], () => {}, Symbol('x')];
    for (const input of inputs) {
      assert.doesNotThrow(() => decodePlanHash(input));
    }
  });

  test('large but finite numbers are clamped, not rejected', () => {
    // A large finite number is valid input; it gets range-clamped.
    const result = decodePlanHash('p:winter_weekday&k:99999&o:0.08&l:99999&s:oracle');
    assert.ok(result, 'finite large numbers are accepted and clamped');
    assert.equal(result.peakPrice, 0.50, 'peak clamped to max');
    assert.equal(result.lambda, 2.5, 'lambda clamped to max');
  });

  test('negative numbers are clamped to minimum', () => {
    const result = decodePlanHash('p:winter_weekday&k:-5&o:-5&l:-5&s:oracle');
    assert.ok(result, 'negative numbers are accepted and clamped');
    assert.equal(result.peakPrice, 0.10, 'peak clamped to min');
    assert.equal(result.offpeakPrice, 0.04, 'offpeak clamped to min');
    assert.equal(result.lambda, 0, 'lambda clamped to min');
  });

  test('prototype pollution is impossible via decoded result', () => {
    // Even if a blocked key somehow appeared, the null-prototype result
    // object cannot pollute Object.prototype.
    const result = decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0&s:oracle');
    assert.ok(result);
    assert.equal({}.polluted, undefined, 'Object.prototype is clean');
    assert.equal(Object.prototype.polluted, undefined, 'Object.prototype is clean');
    // Trying to set __proto__ on the result does nothing harmful
    try {
      result.__proto__ = { polluted: true };
    } catch {}
    assert.equal({}.polluted, undefined, 'Object.prototype still clean after __proto__ assignment attempt');
  });
});

// ---------------------------------------------------------------------------
// Print shift card model
// ---------------------------------------------------------------------------

describe('print shift card model', () => {
  // Build real engine results for all presets and verify the card model.
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: model has correct structure and real savings`, () => {
      const dataset = buildDataset(presetId, { lambda: 0 });
      const baseline = evaluateBaseline(dataset);
      const optimized = optimize(dataset);
      const model = buildShiftCardModel(dataset, baseline, optimized);

      // Basic structure
      assert.equal(model.presetName, PRESETS[presetId].name);
      assert.equal(model.peakHoursLabel, '16:00 to 21:00');
      assert.ok(Array.isArray(model.appliances));
      assert.ok(model.appliances.length > 0, 'at least one appliance has a run window');

      // Savings are real numbers (optimized beats baseline)
      assert.ok(model.billSavingsUSD > 0, `bill savings positive: ${model.billSavingsUSD}`);
      assert.ok(model.carbonSavingsKG > 0, `carbon savings positive: ${model.carbonSavingsKG}`);
      assert.ok(model.billSavingsLabel.startsWith('$'));
      assert.ok(model.carbonSavingsLabel.endsWith('kg'));

      // Every appliance entry has required fields
      for (const app of model.appliances) {
        assert.ok(app.name, 'appliance has a name');
        assert.ok(app.powerLabel, 'appliance has a power label');
        assert.ok(Array.isArray(app.runs) && app.runs.length > 0, 'appliance has run windows');
        assert.equal(typeof app.overlapsPeak, 'boolean');
        for (const run of app.runs) {
          assert.match(run, /^\d{2}:00 to \d{2}:00$/, `run label format: ${run}`);
        }
      }
    });

    test(`${presetId}: peak overlap flag is accurately computed`, () => {
      const dataset = buildDataset(presetId, { lambda: 0 });
      const baseline = evaluateBaseline(dataset);
      const optimized = optimize(dataset);
      const model = buildShiftCardModel(dataset, baseline, optimized);

      // Verify the overlapsPeak flag matches manual computation from placements.
      for (const app of model.appliances) {
        const placement = optimized.placements[app.id];
        let manualOverlap = false;
        for (let h = 0; h < 24; h++) {
          if ((placement[h] || 0) > 1e-6 && h >= 16 && h < 21) {
            manualOverlap = true;
            break;
          }
        }
        assert.equal(app.overlapsPeak, manualOverlap, `${app.name} overlapsPeak flag matches placement data`);
      }

      // The optimized plan must cost strictly less than baseline (the whole point).
      assert.ok(
        optimized.telemetry.billUSD < baseline.telemetry.billUSD,
        `optimized bill $${optimized.telemetry.billUSD.toFixed(2)} < baseline $${baseline.telemetry.billUSD.toFixed(2)}`
      );
    });
  }

  test('model values match engine telemetry exactly', () => {
    const dataset = buildDataset('winter_weekday', { lambda: 0 });
    const baseline = evaluateBaseline(dataset);
    const optimized = optimize(dataset);
    const model = buildShiftCardModel(dataset, baseline, optimized);

    const expectedBillSavings = baseline.telemetry.billUSD - optimized.telemetry.billUSD;
    const expectedCarbonSavings = baseline.telemetry.carbonKG - optimized.telemetry.carbonKG;

    assert.ok(Math.abs(model.billSavingsUSD - expectedBillSavings) < 1e-9);
    assert.ok(Math.abs(model.carbonSavingsKG - expectedCarbonSavings) < 1e-9);
    assert.equal(model.baselineBillLabel, `$${baseline.telemetry.billUSD.toFixed(2)}`);
    assert.equal(model.optimizedBillLabel, `$${optimized.telemetry.billUSD.toFixed(2)}`);
    assert.equal(model.baselineCarbonLabel, `${baseline.telemetry.carbonKG.toFixed(2)} kg`);
    assert.equal(model.optimizedCarbonLabel, `${optimized.telemetry.carbonKG.toFixed(2)} kg`);
  });

  test('model contains no NaN or undefined anywhere', () => {
    for (const presetId of PRESET_ORDER) {
      const dataset = buildDataset(presetId, { lambda: 0.5 });
      const baseline = evaluateBaseline(dataset);
      const optimized = optimize(dataset);
      const model = buildShiftCardModel(dataset, baseline, optimized);
      const json = JSON.stringify(model);
      assert.ok(!json.includes('null'), `${presetId}: no null values`);
      assert.ok(!json.includes('NaN'), `${presetId}: no NaN values`);
      assert.ok(!json.includes('undefined'), `${presetId}: no undefined values`);
      assert.ok(!json.includes('Infinity'), `${presetId}: no Infinity values`);
    }
  });

  test('print card pareto rows use lambdaLabel and never print undefined (v10 regression)', () => {
    // The v10 rename of pctLabel to lambdaLabel briefly left print-card.js
    // reading the removed field, which would have printed "undefined" on the
    // printable shift card. Build the model WITH a pareto result and verify.
    for (const presetId of PRESET_ORDER) {
      const dataset = buildDataset(presetId, { lambda: 0 });
      const baseline = evaluateBaseline(dataset);
      const optimized = optimize(dataset);
      const paretoResult = computeParetoFrontier(dataset);
      const model = buildShiftCardModel(dataset, baseline, optimized, null, paretoResult);
      assert.ok(model.pareto, `${presetId}: pareto model present`);
      assert.equal(model.pareto.rows.length, 5, `${presetId}: 5 pareto rows`);
      for (const row of model.pareto.rows) {
        assert.ok(!row.label.includes('undefined'), `${presetId}: label has no undefined: ${row.label}`);
        assert.ok(/\(\d+\.\d{2}\)$/.test(row.label), `${presetId}: label ends with lambda value: ${row.label}`);
        assert.ok(!row.macLabel.includes('undefined'), `${presetId}: macLabel has no undefined`);
      }
      const json = JSON.stringify(model);
      assert.ok(!json.includes('undefined'), `${presetId}: no undefined anywhere in model`);
    }
  });
});

// ---------------------------------------------------------------------------
// findRunWindows
// ---------------------------------------------------------------------------

describe('findRunWindows', () => {
  test('finds a single contiguous block', () => {
    const placement = new Array(24).fill(0);
    placement[10] = 1.5;
    placement[11] = 1.5;
    const runs = findRunWindows(placement, { type: 'block' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].start, 10);
    assert.equal(runs[0].end, 12);
    assert.equal(runs[0].label, '10:00 to 12:00');
  });

  test('finds multiple separate runs', () => {
    const placement = new Array(24).fill(0);
    placement[2] = 7.2;
    placement[3] = 7.2;
    placement[14] = 7.2;
    const runs = findRunWindows(placement, { type: 'splittable' });
    assert.equal(runs.length, 2);
    assert.equal(runs[0].label, '02:00 to 04:00');
    assert.equal(runs[1].label, '14:00 to 15:00');
  });

  test('handles empty placement', () => {
    const runs = findRunWindows(new Array(24).fill(0), { type: 'block' });
    assert.equal(runs.length, 0);
  });

  test('handles run wrapping past midnight', () => {
    const placement = new Array(24).fill(0);
    placement[23] = 4.0;
    placement[0] = 4.0;
    placement[1] = 4.0;
    // Hour 23 and hours 0-1 are NOT contiguous in array order (23 is last,
    // 0 is first), so they appear as two separate runs. This is correct
    // behavior for display purposes: the card shows "23:00 to 24:00" and
    // "00:00 to 02:00" as separate lines.
    const runs = findRunWindows(placement, { type: 'block' });
    assert.equal(runs.length, 2);
  });

  test('handles run ending at hour 24', () => {
    const placement = new Array(24).fill(0);
    placement[22] = 1.0;
    placement[23] = 1.0;
    const runs = findRunWindows(placement, { type: 'block' });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].label, '22:00 to 00:00');
  });
});

describe('print-card native Cmd+P and formatting hygiene', () => {
  const src = readFileSync(join(ROOT, 'print-card.js'), 'utf8');

  test('wires beforeprint listener so native Cmd+P populates shift card', () => {
    assert.match(src, /window\.addEventListener\(\s*['"]beforeprint['"]\s*,\s*populateShiftCard\s*\)/);
  });

  test('does not double-prefix dollar signs on bill labels', () => {
    assert.ok(!src.includes('$${model.optimizedBillLabel}'), 'no double $ prefix on optimizedBillLabel');
    assert.ok(!src.includes('$${model.baselineBillLabel}'), 'no double $ prefix on baselineBillLabel');
  });
});
