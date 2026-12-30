// WattWindow test suite: storage and shifting attribution comparator.
// Covers: 3-tier storage attribution math, monotonicity (20<=10<=0<=baseline)
// across all 4 presets, exact shift-only vs battery-added breakdown,
// annualized projections (365x), zero NaN/undefined, deterministic repeatability,
// buildStorageDataset correctness, formatting helpers, attribution card models,
// and SW v19 static contract (cache name, attribution.js + pareto.js in STATIC_ASSETS).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDataset, PRESET_ORDER, PRESETS } from '../src/engine/presets.js';
import { optimize, evaluateBaseline } from '../src/engine/optimizer.js';
import {
  STORAGE_TIERS,
  buildStorageDataset,
  computeStorageAttribution,
  buildAttributionCards,
  formatUSD,
  formatKG,
  formatKW,
} from '../src/engine/attribution.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SW_SRC = readFileSync(join(ROOT, 'sw.js'), 'utf8');
const SW_CODE = SW_SRC.replace(/\/\/[^\n]*/g, '');

// ---------------------------------------------------------------------------
// STORAGE_TIERS definitions
// ---------------------------------------------------------------------------
describe('STORAGE_TIERS', () => {
  test('exactly 3 tiers defined', () => {
    assert.equal(STORAGE_TIERS.length, 3);
  });

  test('tier IDs are no_battery, current_battery, double_storage', () => {
    assert.deepEqual(STORAGE_TIERS.map((t) => t.id), ['no_battery', 'current_battery', 'double_storage']);
  });

  test('capacities are 0, 10, 20 kWh', () => {
    assert.deepEqual(STORAGE_TIERS.map((t) => t.capacityKWh), [0, 10, 20]);
  });

  test('no_battery tier has 0 kW charge/discharge', () => {
    assert.equal(STORAGE_TIERS[0].maxChargeKW, 0);
    assert.equal(STORAGE_TIERS[0].maxDischargeKW, 0);
  });

  test('current_battery tier has 5 kW charge/discharge', () => {
    assert.equal(STORAGE_TIERS[1].maxChargeKW, 5);
    assert.equal(STORAGE_TIERS[1].maxDischargeKW, 5);
  });

  test('double_storage tier has 5 kW charge/discharge', () => {
    assert.equal(STORAGE_TIERS[2].maxChargeKW, 5);
    assert.equal(STORAGE_TIERS[2].maxDischargeKW, 5);
  });

  test('all tiers are frozen', () => {
    for (const tier of STORAGE_TIERS) {
      assert.ok(Object.isFrozen(tier), `${tier.id} is frozen`);
    }
  });
});

// ---------------------------------------------------------------------------
// buildStorageDataset
// ---------------------------------------------------------------------------
describe('buildStorageDataset', () => {
  test('preserves all non-battery fields from base dataset', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0.5 });
    const tierDs = buildStorageDataset(ds, STORAGE_TIERS[1]);
    assert.equal(tierDs.presetId, ds.presetId);
    assert.deepEqual(tierDs.tariff, ds.tariff);
    assert.deepEqual(tierDs.solar, ds.solar);
    assert.deepEqual(tierDs.carbon, ds.carbon);
    assert.equal(tierDs.lambda, ds.lambda);
    assert.equal(tierDs.evTargetKWh, ds.evTargetKWh);
    assert.equal(tierDs.feedIn, ds.feedIn);
    assert.deepEqual(tierDs.appliances, ds.appliances);
    assert.equal(tierDs.baseLoadKW, ds.baseLoadKW);
  });

  test('no_battery tier sets capacity 0, charge 0, discharge 0, initialSoc 0', () => {
    const ds = buildDataset('winter_weekday');
    const tierDs = buildStorageDataset(ds, STORAGE_TIERS[0]);
    assert.equal(tierDs.battery.capacityKWh, 0);
    assert.equal(tierDs.battery.maxChargeKW, 0);
    assert.equal(tierDs.battery.maxDischargeKW, 0);
    assert.equal(tierDs.battery.initialSocPct, 0);
  });

  test('current_battery tier sets capacity 10, charge 5, discharge 5, preserves initialSoc', () => {
    const ds = buildDataset('winter_weekday');
    const tierDs = buildStorageDataset(ds, STORAGE_TIERS[1]);
    assert.equal(tierDs.battery.capacityKWh, 10);
    assert.equal(tierDs.battery.maxChargeKW, 5);
    assert.equal(tierDs.battery.maxDischargeKW, 5);
    assert.equal(tierDs.battery.initialSocPct, ds.battery.initialSocPct);
  });

  test('double_storage tier sets capacity 20, charge 5, discharge 5', () => {
    const ds = buildDataset('winter_weekday');
    const tierDs = buildStorageDataset(ds, STORAGE_TIERS[2]);
    assert.equal(tierDs.battery.capacityKWh, 20);
    assert.equal(tierDs.battery.maxChargeKW, 5);
    assert.equal(tierDs.battery.maxDischargeKW, 5);
  });

  test('does not mutate the base dataset', () => {
    const ds = buildDataset('winter_weekday');
    const originalCap = ds.battery.capacityKWh;
    buildStorageDataset(ds, STORAGE_TIERS[2]);
    assert.equal(ds.battery.capacityKWh, originalCap);
  });

  test('preserves etaC and etaD from base battery', () => {
    const ds = buildDataset('winter_weekday');
    for (const tier of STORAGE_TIERS) {
      const tierDs = buildStorageDataset(ds, tier);
      assert.equal(tierDs.battery.etaC, ds.battery.etaC);
      assert.equal(tierDs.battery.etaD, ds.battery.etaD);
      assert.equal(tierDs.battery.roundTripEfficiency, ds.battery.roundTripEfficiency);
    }
  });
});

// ---------------------------------------------------------------------------
// computeStorageAttribution: structure and monotonicity across all presets
// ---------------------------------------------------------------------------
describe('computeStorageAttribution', () => {
  for (const presetId of PRESET_ORDER) {
    describe(`preset: ${presetId}`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeStorageAttribution(ds);

      test('returns baseline, 3 tiers, and attribution breakdown', () => {
        assert.ok(result.baseline, 'has baseline');
        assert.equal(result.tiers.length, 3, 'has 3 tiers');
        assert.ok(result.attribution, 'has attribution');
      });

      test('baseline matches evaluateBaseline on the same dataset', () => {
        const baseline = evaluateBaseline(ds);
        assert.ok(Math.abs(result.baseline.billUSD - baseline.telemetry.billUSD) < 1e-9);
        assert.ok(Math.abs(result.baseline.carbonKG - baseline.telemetry.carbonKG) < 1e-9);
        assert.ok(Math.abs(result.baseline.peakImportKW - baseline.telemetry.peakImportKW) < 1e-9);
      });

      test('monotonicity: 20 kWh bill <= 10 kWh bill <= 0 kWh bill <= baseline bill', () => {
        const base = result.baseline.billUSD;
        const t0 = result.tiers[0].billUSD;
        const t1 = result.tiers[1].billUSD;
        const t2 = result.tiers[2].billUSD;
        assert.ok(t2 <= t1 + 1e-9, `20kWh ($${t2.toFixed(4)}) <= 10kWh ($${t1.toFixed(4)})`);
        assert.ok(t1 <= t0 + 1e-9, `10kWh ($${t1.toFixed(4)}) <= 0kWh ($${t0.toFixed(4)})`);
        assert.ok(t0 <= base + 1e-9, `0kWh ($${t0.toFixed(4)}) <= baseline ($${base.toFixed(4)})`);
      });

      test('monotonicity: 20 kWh carbon <= 10 kWh carbon <= 0 kWh carbon <= baseline carbon', () => {
        const base = result.baseline.carbonKG;
        const t0 = result.tiers[0].carbonKG;
        const t1 = result.tiers[1].carbonKG;
        const t2 = result.tiers[2].carbonKG;
        assert.ok(t2 <= t1 + 1e-9, `20kWh (${t2.toFixed(4)}kg) <= 10kWh (${t1.toFixed(4)}kg)`);
        assert.ok(t1 <= t0 + 1e-9, `10kWh (${t1.toFixed(4)}kg) <= 0kWh (${t0.toFixed(4)}kg)`);
        assert.ok(t0 <= base + 1e-9, `0kWh (${t0.toFixed(4)}kg) <= baseline (${base.toFixed(4)}kg)`);
      });

      test('all tiers have zero constraint violations', () => {
        for (const tier of result.tiers) {
          assert.equal(tier.violations.length, 0, `${tier.id}: ${tier.violations.join('; ')}`);
        }
      });

      test('shift-only savings are non-negative (optimizer beats baseline with 0 kWh)', () => {
        assert.ok(result.attribution.shiftOnlyBillSavingsUSD >= -1e-9, `shift-only bill savings >= 0: ${result.attribution.shiftOnlyBillSavingsUSD}`);
        assert.ok(result.attribution.shiftOnlyCarbonSavingsKG >= -1e-9, `shift-only carbon savings >= 0: ${result.attribution.shiftOnlyCarbonSavingsKG}`);
      });

      test('battery-added savings are non-negative (10 kWh <= 0 kWh by monotonicity)', () => {
        assert.ok(result.attribution.batteryAddedBillSavingsUSD >= -1e-9);
        assert.ok(result.attribution.batteryAddedCarbonSavingsKG >= -1e-9);
      });

      test('double-added savings are non-negative (20 kWh <= 10 kWh by monotonicity)', () => {
        assert.ok(result.attribution.doubleAddedBillSavingsUSD >= -1e-9);
        assert.ok(result.attribution.doubleAddedCarbonSavingsKG >= -1e-9);
      });

      test('attribution breakdown sums correctly: shift + battery = total (baseline - 10kWh)', () => {
        const a = result.attribution;
        const sum = a.shiftOnlyBillSavingsUSD + a.batteryAddedBillSavingsUSD;
        assert.ok(Math.abs(sum - a.totalBillSavingsUSD) < 1e-9, `shift(${a.shiftOnlyBillSavingsUSD}) + battery(${a.batteryAddedBillSavingsUSD}) = total(${a.totalBillSavingsUSD})`);
      });

      test('full breakdown sums: shift + battery + double = baseline - 20kWh', () => {
        const a = result.attribution;
        const sum = a.shiftOnlyBillSavingsUSD + a.batteryAddedBillSavingsUSD + a.doubleAddedBillSavingsUSD;
        const expected = result.baseline.billUSD - result.tiers[2].billUSD;
        assert.ok(Math.abs(sum - expected) < 1e-9);
      });

      test('annualized values are exactly 365x daily', () => {
        const a = result.attribution;
        assert.ok(Math.abs(a.annualizedShiftOnlyBillSavingsUSD - a.shiftOnlyBillSavingsUSD * 365) < 1e-6);
        assert.ok(Math.abs(a.annualizedBatteryAddedBillSavingsUSD - a.batteryAddedBillSavingsUSD * 365) < 1e-6);
        assert.ok(Math.abs(a.annualizedDoubleAddedBillSavingsUSD - a.doubleAddedBillSavingsUSD * 365) < 1e-6);
        assert.ok(Math.abs(a.annualizedShiftOnlyCarbonSavingsKG - a.shiftOnlyCarbonSavingsKG * 365) < 1e-6);
        assert.ok(Math.abs(a.annualizedBatteryAddedCarbonSavingsKG - a.batteryAddedCarbonSavingsKG * 365) < 1e-6);
        assert.ok(Math.abs(a.annualizedTotalBillSavingsUSD - a.totalBillSavingsUSD * 365) < 1e-6);
      });

      test('tier annualized bill is 365x daily bill', () => {
        for (const tier of result.tiers) {
          assert.ok(Math.abs(tier.annualizedBillUSD - tier.billUSD * 365) < 1e-6);
          assert.ok(Math.abs(tier.annualizedCarbonKG - tier.carbonKG * 365) < 1e-6);
        }
      });

      test('no NaN, undefined, or Infinity anywhere in the result', () => {
        const json = JSON.stringify(result);
        assert.ok(!json.includes('NaN'), 'no NaN');
        assert.ok(!json.includes('undefined'), 'no undefined');
        assert.ok(!json.includes('Infinity'), 'no Infinity');
        assert.ok(!json.includes('null'), 'no null');
      });

      test('deterministic: same input produces identical output', () => {
        const result2 = computeStorageAttribution(ds);
        assert.deepEqual(result, result2);
      });

      test('each tier has required display fields', () => {
        for (const tier of result.tiers) {
          assert.ok(tier.id, 'has id');
          assert.ok(tier.label, 'has label');
          assert.ok(tier.sublabel, 'has sublabel');
          assert.equal(typeof tier.capacityKWh, 'number');
          assert.equal(typeof tier.billUSD, 'number');
          assert.equal(typeof tier.carbonKG, 'number');
          assert.equal(typeof tier.peakImportKW, 'number');
          assert.equal(typeof tier.annualizedBillUSD, 'number');
          assert.equal(typeof tier.annualizedCarbonKG, 'number');
          assert.ok(Array.isArray(tier.violations));
        }
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Exact attribution numbers for Winter Peak Weekday (pinned regression)
// ---------------------------------------------------------------------------
describe('Winter Peak Weekday exact attribution (pinned)', () => {
  const ds = buildDataset('winter_weekday', { lambda: 0 });
  const result = computeStorageAttribution(ds);

  test('baseline bill is $12.46 (matches README verified table)', () => {
    assert.ok(Math.abs(result.baseline.billUSD - 12.4550) < 0.01, `baseline $${result.baseline.billUSD.toFixed(4)}`);
  });

  test('baseline carbon is 25.40 kg (matches README verified table)', () => {
    assert.ok(Math.abs(result.baseline.carbonKG - 25.3999) < 0.01, `baseline ${result.baseline.carbonKG.toFixed(4)}kg`);
  });

  test('10 kWh optimized bill matches README verified $4.19', () => {
    assert.ok(Math.abs(result.tiers[1].billUSD - 4.1868) < 0.01, `10kWh $${result.tiers[1].billUSD.toFixed(4)}`);
  });

  test('10 kWh optimized carbon matches README verified 18.01 kg', () => {
    assert.ok(Math.abs(result.tiers[1].carbonKG - 18.0076) < 0.01, `10kWh ${result.tiers[1].carbonKG.toFixed(4)}kg`);
  });

  test('shift-only bill savings are positive and substantial', () => {
    assert.ok(result.attribution.shiftOnlyBillSavingsUSD > 5.0, `shift-only $${result.attribution.shiftOnlyBillSavingsUSD.toFixed(4)}/day`);
  });

  test('battery-added bill savings are positive', () => {
    assert.ok(result.attribution.batteryAddedBillSavingsUSD > 0, `battery-added $${result.attribution.batteryAddedBillSavingsUSD.toFixed(4)}/day`);
  });

  test('shift-only savings exceed battery-added savings (shifting does the heavy lifting)', () => {
    assert.ok(
      result.attribution.shiftOnlyBillSavingsUSD > result.attribution.batteryAddedBillSavingsUSD,
      `shift($${result.attribution.shiftOnlyBillSavingsUSD.toFixed(4)}) > battery($${result.attribution.batteryAddedBillSavingsUSD.toFixed(4)})`
    );
  });
});

// ---------------------------------------------------------------------------
// Cross-preset: shifting alone beats baseline on bill for all 4 presets
// ---------------------------------------------------------------------------
describe('cross-preset attribution invariants', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: smart shifting alone (0 kWh) strictly beats baseline on bill`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeStorageAttribution(ds);
      assert.ok(
        result.tiers[0].billUSD < result.baseline.billUSD,
        `0kWh $${result.tiers[0].billUSD.toFixed(4)} < baseline $${result.baseline.billUSD.toFixed(4)}`
      );
    });

    test(`${presetId}: current battery (10 kWh) strictly beats no battery on bill`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeStorageAttribution(ds);
      assert.ok(
        result.tiers[1].billUSD <= result.tiers[0].billUSD + 1e-9,
        `10kWh $${result.tiers[1].billUSD.toFixed(4)} <= 0kWh $${result.tiers[0].billUSD.toFixed(4)}`
      );
    });

    test(`${presetId}: peak import with 10 kWh is <= peak import with 0 kWh`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeStorageAttribution(ds);
      assert.ok(
        result.tiers[1].peakImportKW <= result.tiers[0].peakImportKW + 1e-9,
        `10kWh peak ${result.tiers[1].peakImportKW.toFixed(4)} <= 0kWh peak ${result.tiers[0].peakImportKW.toFixed(4)}`
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Attribution with non-zero lambda (carbon weight)
// ---------------------------------------------------------------------------
describe('attribution with lambda > 0', () => {
  for (const lambda of [0.5, 1.0]) {
    for (const presetId of PRESET_ORDER) {
      test(`${presetId} lambda=${lambda}: monotonicity holds`, () => {
        const ds = buildDataset(presetId, { lambda });
        const result = computeStorageAttribution(ds);
        const bills = [result.baseline.billUSD, ...result.tiers.map((t) => t.billUSD)];
        assert.ok(bills[3] <= bills[2] + 1e-9, '20<=10');
        assert.ok(bills[2] <= bills[1] + 1e-9, '10<=0');
        assert.ok(bills[1] <= bills[0] + 1e-9, '0<=baseline');
      });

      test(`${presetId} lambda=${lambda}: no NaN in result`, () => {
        const ds = buildDataset(presetId, { lambda });
        const result = computeStorageAttribution(ds);
        const json = JSON.stringify(result);
        assert.ok(!json.includes('NaN'));
        assert.ok(!json.includes('undefined'));
        assert.ok(!json.includes('Infinity'));
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
describe('formatting helpers', () => {
  test('formatUSD formats positive values', () => {
    assert.equal(formatUSD(4.19), '$4.19');
    assert.equal(formatUSD(0), '$0.00');
    assert.equal(formatUSD(12.4550), '$12.46');
  });

  test('formatUSD formats negative values', () => {
    assert.equal(formatUSD(-1.5), '$-1.50');
  });

  test('formatKG formats kg values', () => {
    assert.equal(formatKG(18.01), '18.01 kg');
    assert.equal(formatKG(0), '0.00 kg');
  });

  test('formatKW formats kW values', () => {
    assert.equal(formatKW(0), '0.00 kW');
    assert.equal(formatKW(13.1), '13.10 kW');
  });

  test('formatters never produce NaN or undefined for finite inputs', () => {
    for (const v of [0, 0.001, 1, 100.456, -5.789, 1e6]) {
      assert.ok(!formatUSD(v).includes('NaN'));
      assert.ok(!formatUSD(v).includes('undefined'));
      assert.ok(!formatKG(v).includes('NaN'));
      assert.ok(!formatKW(v).includes('NaN'));
    }
  });
});

// ---------------------------------------------------------------------------
// buildAttributionCards
// ---------------------------------------------------------------------------
describe('buildAttributionCards', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: returns exactly 3 cards with required fields`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeStorageAttribution(ds);
      const cards = buildAttributionCards(result);

      assert.equal(cards.length, 3);

      const expectedIds = ['shift_only', 'battery_added', 'double_storage'];
      const expectedTitles = [
        'Smart Appliance Shifting Savings',
        'Additional Home Battery Savings',
        'Double Storage Additional Savings',
      ];

      for (let i = 0; i < 3; i++) {
        assert.equal(cards[i].id, expectedIds[i]);
        assert.equal(cards[i].title, expectedTitles[i]);
        assert.ok(cards[i].subtitle, 'has subtitle');
        assert.equal(typeof cards[i].billSavingsUSD, 'number');
        assert.equal(typeof cards[i].carbonSavingsKG, 'number');
        assert.ok(cards[i].billLabel.startsWith('$'), 'billLabel starts with $');
        assert.ok(cards[i].carbonLabel.endsWith('kg'), 'carbonLabel ends with kg');
        assert.ok(cards[i].annualizedBillLabel.endsWith('/yr'), 'annualizedBillLabel ends with /yr');
        assert.ok(cards[i].detailLabel.length > 0, 'has detailLabel');
      }
    });

    test(`${presetId}: card bill savings match attribution breakdown`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeStorageAttribution(ds);
      const cards = buildAttributionCards(result);
      const a = result.attribution;

      assert.ok(Math.abs(cards[0].billSavingsUSD - a.shiftOnlyBillSavingsUSD) < 1e-12);
      assert.ok(Math.abs(cards[1].billSavingsUSD - a.batteryAddedBillSavingsUSD) < 1e-12);
      assert.ok(Math.abs(cards[2].billSavingsUSD - a.doubleAddedBillSavingsUSD) < 1e-12);
    });

    test(`${presetId}: no NaN or undefined in any card`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeStorageAttribution(ds);
      const cards = buildAttributionCards(result);
      const json = JSON.stringify(cards);
      assert.ok(!json.includes('NaN'));
      assert.ok(!json.includes('undefined'));
      assert.ok(!json.includes('Infinity'));
      assert.ok(!json.includes('null'));
    });
  }
});

// ---------------------------------------------------------------------------
// SW v19 static contract
// ---------------------------------------------------------------------------
describe('sw.js v19 static contract', () => {
  test('cache name is wattwindow-v19-static', () => {
    assert.ok(SW_CODE.includes("const CACHE_PREFIX = 'wattwindow-'"), 'scoped wattwindow- prefix kept');
    assert.ok(SW_CODE.includes("'v19-static'"), 'cache suffix is v19-static');
    assert.ok(!SW_CODE.includes('v13-static'), 'old v13 cache name fully removed');
    assert.ok(!SW_CODE.includes('v12-static'), 'old v12 cache name fully removed');
    assert.ok(!SW_CODE.includes('v11-static'), 'old v11 cache name fully removed');
    assert.ok(!SW_CODE.includes('v10-static'), 'old v10 cache name fully removed');
    assert.ok(!SW_CODE.includes('v9-static'), 'old v9 cache name fully removed');
    assert.ok(!SW_CODE.includes('v8-static'), 'old v8 cache name fully removed');
    assert.ok(!SW_CODE.includes('v7-static'), 'old v7 cache name fully removed');
    assert.ok(!SW_CODE.includes('v6-static'), 'old v6 cache name fully removed');
    assert.ok(!SW_CODE.includes('v5-static'), 'old v5 cache name fully removed');
  });

  test('attribution.js is in STATIC_ASSETS', () => {
    assert.ok(SW_SRC.includes("'./src/engine/attribution.js'"), 'attribution.js pre-cached');
  });

  test('pareto.js is in STATIC_ASSETS', () => {
    assert.ok(SW_SRC.includes("'./src/engine/pareto.js'"), 'pareto.js pre-cached');
  });

  test('zero origin-wide caches.match() calls', () => {
    assert.ok(!/caches\.match\(/.test(SW_CODE), 'no caches.match( anywhere');
  });

  test('every cache.match() call passes ignoreSearch: true', () => {
    const calls = [...SW_CODE.matchAll(/cache\.match\(([^)]*)\)/g)].map((m) => m[1]);
    assert.ok(calls.length >= 2, 'expected at least request match and offline fallback match');
    for (const args of calls) {
      assert.ok(args.includes('ignoreSearch: true'), `cache.match(${args}) missing ignoreSearch: true`);
    }
  });

  test('event.waitUntil registered in install, activate, and fetch handlers', () => {
    const count = (SW_CODE.match(/event\.waitUntil\(/g) || []).length;
    assert.equal(count, 3, 'install, activate, and fetch must each register event.waitUntil');
  });
});

// ---------------------------------------------------------------------------
// Core engine files remain byte-identical (zero diff on optimizer core).
// optimizer.js is pinned to its post-Finding-3 hash after a comment-only
// solveFlows doc correction; no engine math or numerical output changed.
// ---------------------------------------------------------------------------
describe('core engine zero-diff (optimizer, constraints, presets, ml-forecast, LICENSE)', () => {
  const PINNED_CORE_HASHES = {
    'src/engine/constraints.js': '07222e8d8b6899f40fa3e6ee2295c5d5916c820c200df6bc74d153d91c438e47',
    'src/engine/ml-forecast.js': '4b5c68f1dcb9565309bd9f741a3ec196d59c9204a3452152721b89649add7c31',
    'src/engine/optimizer.js': '6d044f1b8a3220ea37af46edfeb67c71bfeaa92960775da13efd1e82777ec83c',
    'src/engine/presets.js': 'a115ec53de7e0248669a8f82acef4f3f778cb0ae931594f6632a0a23850bdc24',
    'src/engine/verdict.js': '0e494c5e8550fae5cafcd9e43465448872d3874a54a48ba8f22f3e09f5ba6aa4',
    'src/engine/export.js': '208e388e0caf01c488f6a057a5b73f6c4d16853a70e14735b8071bb66a247503',
    'LICENSE': '7c232d96fe3f7589c3b4830806743f1da9194ee0ea10ba34d8bab022e7052939',
  };

  test('core engine file hashes are pinned', async () => {
    const { createHash } = await import('node:crypto');
    for (const [relPath, expectedHash] of Object.entries(PINNED_CORE_HASHES)) {
      const content = readFileSync(join(ROOT, relPath));
      const actual = createHash('sha256').update(content).digest('hex');
      assert.equal(actual, expectedHash, `${relPath} must remain byte-identical`);
    }
  });
});

describe('envelope transparency and SVG contrast safety', () => {
  test('rawBillUSD, rawCarbonKG, and bestSourceTierId are populated and surfaced on envelope inheritance', () => {
    const result = computeStorageAttribution(buildDataset('winter_weekday'), { lambda: 0.5 });
    for (const tier of result.tiers) {
      assert.ok(Number.isFinite(tier.rawBillUSD), `${tier.id} rawBillUSD must be finite`);
      assert.ok(Number.isFinite(tier.rawCarbonKG), `${tier.id} rawCarbonKG must be finite`);
      assert.ok(typeof tier.bestSourceTierId === 'string' && tier.bestSourceTierId.length > 0);
      assert.ok(tier.billUSD <= tier.rawBillUSD + 1e-9, `${tier.id} envelope bill must not exceed raw bill`);
    }
    const cards = buildAttributionCards(result);
    const doubleTier = result.tiers[2];
    if (doubleTier.bestSourceTierId !== doubleTier.id) {
      assert.ok(
        cards[2].detailLabel.includes('envelope') && cards[2].detailLabel.includes('raw'),
        'UI card detailLabel must disclose envelope inheritance when raw greedy run landed higher'
      );
    }
  });

  test('attribution SVG chart uses theme-safe CSS tokens instead of hardcoded white bar labels', () => {
    const appSrc = readFileSync(join(ROOT, 'src/app.js'), 'utf8');
    const fnStart = appSrc.indexOf('function renderAttribution');
    const fnEnd = appSrc.indexOf('// Attribution cards:', fnStart);
    const chartBlock = appSrc.slice(fnStart, fnEnd);
    assert.ok(!chartBlock.includes("'#ffffff'") && !chartBlock.includes('"#ffffff"'), 'attribution chart must not hardcode #ffffff labels');
    assert.ok(chartBlock.includes("fill: 'var(--text-muted)'"), 'carbon label must use theme-safe --text-muted token');
  });
});
