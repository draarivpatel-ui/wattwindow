// WattWindow test suite: submitted-copy numerical accuracy (P0-1 regression).
// The v9 README and DEVPOST_SUBMISSION_PACK both claimed smart shifting
// delivers "57-87%" of total bill savings; the engine-verified range is
// 81.5-93.9%. This suite recomputes the shifting share live from
// computeStorageAttribution() on every preset and asserts the documentation
// figures match the engine exactly, so a copied-from-the-wrong-source
// number can never ship again.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDataset, PRESET_ORDER } from '../src/engine/presets.js';
import { computeStorageAttribution } from '../src/engine/attribution.js';
import { compare } from '../src/engine/optimizer.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const README = readFileSync(join(ROOT, 'README.md'), 'utf8');
const DEVPOST = readFileSync(join(ROOT, 'DEVPOST_SUBMISSION_PACK.md'), 'utf8');

// ---------------------------------------------------------------------------
// Live engine computation of the smart-shifting share of total bill savings
// ---------------------------------------------------------------------------
// shiftShare = shiftOnlyBillSavingsUSD / totalBillSavingsUSD * 100, where
// totalBillSavingsUSD is measured against the current-battery tier (the
// headline "total savings" the documentation quotes).
function engineShiftShares() {
  const shares = {};
  for (const presetId of PRESET_ORDER) {
    const ds = buildDataset(presetId, { lambda: 0 });
    const result = computeStorageAttribution(ds);
    const a = result.attribution;
    shares[presetId] = (a.shiftOnlyBillSavingsUSD / a.totalBillSavingsUSD) * 100;
  }
  return shares;
}

const shares = engineShiftShares();
const shareValues = Object.values(shares);
const minShare = Math.min(...shareValues);
const maxShare = Math.max(...shareValues);

// ---------------------------------------------------------------------------
// Engine sanity: the shares themselves
// ---------------------------------------------------------------------------
describe('engine-computed shifting share', () => {
  test('all four presets compute a finite positive share', () => {
    for (const presetId of PRESET_ORDER) {
      assert.ok(Number.isFinite(shares[presetId]), `${presetId} share finite`);
      assert.ok(shares[presetId] > 0 && shares[presetId] < 100, `${presetId} share in (0,100)`);
    }
  });

  test('engine-verified range is 81.5-93.9 percent (1 decimal)', () => {
    // Pinned regression values from the independent recompute:
    // Winter 86.5%, Summer 93.9%, EV Road-Trip 81.5%, Cloudy 87.3%.
    assert.equal(minShare.toFixed(1), '81.5');
    assert.equal(maxShare.toFixed(1), '93.9');
    assert.equal(shares.winter_weekday.toFixed(1), '86.5');
    assert.equal(shares.summer_heatwave.toFixed(1), '93.9');
    assert.equal(shares.ev_road_trip.toFixed(1), '81.5');
    assert.equal(shares.cloudy_low_solar.toFixed(1), '87.3');
  });
});

// ---------------------------------------------------------------------------
// Documentation parity: README and DEVPOST must quote the live engine numbers
// ---------------------------------------------------------------------------
describe('README shifting-share copy matches the live engine', () => {
  test('README quotes the exact engine-verified range', () => {
    const rangeStr = `${minShare.toFixed(1)}-${maxShare.toFixed(1)}%`;
    assert.ok(
      README.includes(rangeStr),
      `README must contain the engine-verified range ${rangeStr}`
    );
  });

  test('README quotes each preset share at 1 decimal', () => {
    for (const presetId of PRESET_ORDER) {
      const pct = `${shares[presetId].toFixed(1)}%`;
      assert.ok(README.includes(pct), `README must contain ${presetId} share ${pct}`);
    }
  });

  test('README no longer contains the false 57-87% claim', () => {
    assert.ok(!README.includes('57-87'), 'README must not contain 57-87');
    assert.ok(!README.includes('57\u201387'), 'README must not contain 57-87 (en dash)');
  });
});

describe('DEVPOST shifting-share copy matches the live engine', () => {
  test('DEVPOST quotes the exact engine-verified range', () => {
    const rangeStr = `${minShare.toFixed(1)}-${maxShare.toFixed(1)}%`;
    assert.ok(
      DEVPOST.includes(rangeStr),
      `DEVPOST must contain the engine-verified range ${rangeStr}`
    );
  });

  test('DEVPOST quotes each preset share at 1 decimal', () => {
    for (const presetId of PRESET_ORDER) {
      const pct = `${shares[presetId].toFixed(1)}%`;
      assert.ok(DEVPOST.includes(pct), `DEVPOST must contain ${presetId} share ${pct}`);
    }
  });

  test('DEVPOST no longer contains the false 57-87% claim', () => {
    assert.ok(!DEVPOST.includes('57-87'), 'DEVPOST must not contain 57-87');
    assert.ok(!DEVPOST.includes('57\u201387'), 'DEVPOST must not contain 57-87 (en dash)');
  });
});

// ---------------------------------------------------------------------------
// No stale shifting-share figure anywhere in runtime copy
// ---------------------------------------------------------------------------
describe('no stale shifting-share figures in runtime copy', () => {
  test('index.html and app.js contain no shifting-share percentage claims', () => {
    const html = readFileSync(join(ROOT, 'index.html'), 'utf8');
    const app = readFileSync(join(ROOT, 'src/app.js'), 'utf8');
    for (const [name, content] of [['index.html', html], ['src/app.js', app]]) {
      assert.ok(!content.includes('57-87'), `${name} must not contain 57-87`);
      // Any "shifting" percentage claim in UI copy must match the engine.
      const claims = content.match(/shifting[^\n]{0,80}?(\d+(?:\.\d+)?)\s*%-\s*(\d+(?:\.\d+)?)\s*%/gi) || [];
      for (const claim of claims) {
        const nums = claim.match(/\d+(?:\.\d+)?/g).map(Number);
        const lo = Math.min(...nums);
        const hi = Math.max(...nums);
        assert.ok(
          Math.abs(lo - Number(minShare.toFixed(1))) < 0.05 ||
            Math.abs(hi - Number(maxShare.toFixed(1))) < 0.05,
          `${name} shifting-share claim "${claim}" must match the engine range`
        );
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Live engine computation of the carbon-reduction range (Finding 1 regression)
// ---------------------------------------------------------------------------
// carbonReductionPct = (baselineCarbonKG - optimizedCarbonKG) / baselineCarbonKG * 100,
// measured at the default bill-first weight (lambda = 0) that the DEVPOST
// results table quotes. The v10.1 DEVPOST claimed "24-44%"; the engine-verified
// range is 23.8-43.6% (EV Road-Trip floor 23.84%, Summer ceiling 43.56%), so the
// documented floor/ceiling must match the live engine across all 4 presets.
function engineCarbonReductions() {
  const out = {};
  for (const presetId of PRESET_ORDER) {
    const ds = buildDataset(presetId, { lambda: 0 });
    const { baseline, optimized } = compare(ds);
    const b = baseline.telemetry.carbonKG;
    const o = optimized.telemetry.carbonKG;
    out[presetId] = ((b - o) / b) * 100;
  }
  return out;
}

const reductions = engineCarbonReductions();
const reductionValues = Object.values(reductions);
const minReduction = Math.min(...reductionValues);
const maxReduction = Math.max(...reductionValues);

describe('engine-computed carbon reduction', () => {
  test('all four presets compute a finite positive reduction', () => {
    for (const presetId of PRESET_ORDER) {
      assert.ok(Number.isFinite(reductions[presetId]), `${presetId} reduction finite`);
      assert.ok(reductions[presetId] > 0 && reductions[presetId] < 100, `${presetId} reduction in (0,100)`);
    }
  });

  test('engine-verified range is 23.8-43.6 percent (1 decimal)', () => {
    // Pinned regression values from the independent recompute:
    // Winter 29.1%, Summer 43.6%, EV Road-Trip 23.8%, Cloudy 27.3%.
    assert.equal(minReduction.toFixed(1), '23.8');
    assert.equal(maxReduction.toFixed(1), '43.6');
    assert.equal(reductions.winter_weekday.toFixed(1), '29.1');
    assert.equal(reductions.summer_heatwave.toFixed(1), '43.6');
    assert.equal(reductions.ev_road_trip.toFixed(1), '23.8');
    assert.equal(reductions.cloudy_low_solar.toFixed(1), '27.3');
  });
});

describe('DEVPOST carbon-reduction copy matches the live engine', () => {
  test('DEVPOST quotes the exact engine-verified range', () => {
    const rangeStr = `${minReduction.toFixed(1)}-${maxReduction.toFixed(1)}%`;
    assert.ok(
      DEVPOST.includes(rangeStr),
      `DEVPOST must contain the engine-verified carbon range ${rangeStr}`
    );
  });

  test('DEVPOST no longer contains the overstated 24-44% claim', () => {
    assert.ok(!DEVPOST.includes('24-44'), 'DEVPOST must not contain 24-44');
    assert.ok(!DEVPOST.includes('24\u201344'), 'DEVPOST must not contain 24-44 (en dash)');
  });
});
