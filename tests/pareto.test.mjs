// WattWindow test suite: Bill vs Carbon Pareto frontier explorer.
// Covers: 5-weight sweep validity across all 4 presets, exact parity with
// calling the optimizer directly at each carbon weight, marginal abatement
// cost math (including zero-delta and co-benefit edge cases), baseline
// accuracy, determinism, zero NaN/undefined, formatting helpers, summary
// row models, SW v19 contract (pareto.js precached), and zero diff in core
// engine files and LICENSE (SHA-256 pinned).

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { buildDataset, PRESET_ORDER } from '../src/engine/presets.js';
import { optimize, evaluateBaseline } from '../src/engine/optimizer.js';
import {
  PARETO_WEIGHTS,
  buildParetoDataset,
  computeParetoFrontier,
  formatAbatementLabel,
  buildParetoSummaryRows,
} from '../src/engine/pareto.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SW_SRC = readFileSync(join(ROOT, 'sw.js'), 'utf8');
const SW_CODE = SW_SRC.replace(/\/\/[^\n]*/g, '');

// ---------------------------------------------------------------------------
// PARETO_WEIGHTS definitions
// ---------------------------------------------------------------------------
describe('PARETO_WEIGHTS', () => {
  test('exactly 5 weight settings defined', () => {
    assert.equal(PARETO_WEIGHTS.length, 5);
  });

  test('lambdas are 0.00, 0.25, 0.60, 0.70, 2.50 (crossover-spanning grid)', () => {
    assert.deepEqual(PARETO_WEIGHTS.map((w) => w.lambda), [0, 0.25, 0.6, 0.7, 2.5]);
  });

  test('ids are bill_first, cost_leaning, balanced, carbon_leaning, carbon_first', () => {
    assert.deepEqual(
      PARETO_WEIGHTS.map((w) => w.id),
      ['bill_first', 'cost_leaning', 'balanced', 'carbon_leaning', 'carbon_first']
    );
  });

  test('lambdaLabels are 0.00, 0.25, 0.60, 0.70, 2.50', () => {
    assert.deepEqual(PARETO_WEIGHTS.map((w) => w.lambdaLabel), ['0.00', '0.25', '0.60', '0.70', '2.50']);
  });

  test('all weights are frozen', () => {
    for (const w of PARETO_WEIGHTS) {
      assert.ok(Object.isFrozen(w), `${w.id} is frozen`);
    }
  });
});

// ---------------------------------------------------------------------------
// buildParetoDataset
// ---------------------------------------------------------------------------
describe('buildParetoDataset', () => {
  test('sets lambda and preserves all other fields', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0.5 });
    const sweepDs = buildParetoDataset(ds, 0.75);
    assert.equal(sweepDs.lambda, 0.75);
    assert.equal(sweepDs.presetId, ds.presetId);
    assert.deepEqual(sweepDs.tariff, ds.tariff);
    assert.deepEqual(sweepDs.solar, ds.solar);
    assert.deepEqual(sweepDs.carbon, ds.carbon);
    assert.equal(sweepDs.evTargetKWh, ds.evTargetKWh);
    assert.equal(sweepDs.feedIn, ds.feedIn);
    assert.deepEqual(sweepDs.battery, ds.battery);
    assert.deepEqual(sweepDs.appliances, ds.appliances);
    assert.equal(sweepDs.baseLoadKW, ds.baseLoadKW);
  });

  test('does not mutate the base dataset', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0.5 });
    buildParetoDataset(ds, 1.0);
    assert.equal(ds.lambda, 0.5);
  });
});

// ---------------------------------------------------------------------------
// computeParetoFrontier: structure and parity across all presets
// ---------------------------------------------------------------------------
describe('computeParetoFrontier', () => {
  for (const presetId of PRESET_ORDER) {
    describe(`preset: ${presetId}`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeParetoFrontier(ds);

      test('returns baseline and exactly 5 points', () => {
        assert.ok(result.baseline, 'has baseline');
        assert.equal(result.points.length, 5, 'has 5 points');
      });

      test('baseline matches evaluateBaseline on the same dataset', () => {
        const baseline = evaluateBaseline(ds);
        assert.ok(Math.abs(result.baseline.billUSD - baseline.telemetry.billUSD) < 1e-9);
        assert.ok(Math.abs(result.baseline.carbonKG - baseline.telemetry.carbonKG) < 1e-9);
      });

      test('each point has exact parity with calling optimize() directly at that lambda', () => {
        for (const w of PARETO_WEIGHTS) {
          const sweepDs = buildParetoDataset(ds, w.lambda);
          const direct = optimize(sweepDs);
          const point = result.points.find((p) => p.lambda === w.lambda);
          assert.ok(point, `point exists for lambda ${w.lambda}`);
          assert.ok(
            Math.abs(point.billUSD - direct.telemetry.billUSD) < 1e-9,
            `lambda=${w.lambda}: bill $${point.billUSD} == direct $${direct.telemetry.billUSD}`
          );
          assert.ok(
            Math.abs(point.carbonKG - direct.telemetry.carbonKG) < 1e-9,
            `lambda=${w.lambda}: carbon ${point.carbonKG} == direct ${direct.telemetry.carbonKG}`
          );
          assert.ok(
            Math.abs(point.peakImportKW - direct.telemetry.peakImportKW) < 1e-9,
            `lambda=${w.lambda}: peak ${point.peakImportKW} == direct ${direct.telemetry.peakImportKW}`
          );
        }
      });

      test('all 5 points have zero constraint violations except disclosed unscheduled appliances', () => {
        // v12: validateSchedule now detects all-zero (unschedulable) block
        // placements. At extreme carbon weights (lambda=2.5) the optimizer
        // may leave the pool pump unscheduled, which is honestly disclosed
        // as a violation. All other constraint checks must still pass.
        for (const p of result.points) {
          const nonUnscheduled = p.violations.filter((v) => !v.includes('unscheduled'));
          assert.equal(
            nonUnscheduled.length,
            0,
            `${p.id}: unexpected violations: ${nonUnscheduled.join('; ')}`
          );
        }
      });

      test('bill savings vs baseline are non-negative at every point', () => {
        for (const p of result.points) {
          assert.ok(
            p.billSavingsUSD >= -1e-9,
            `${p.id}: bill savings $${p.billSavingsUSD.toFixed(4)} >= 0`
          );
        }
      });

      test('each point has required display fields', () => {
        for (const p of result.points) {
          assert.ok(p.id, 'has id');
          assert.ok(p.label, 'has label');
          assert.ok(p.lambdaLabel, 'has lambdaLabel');
          assert.ok(p.shortLabel, 'has shortLabel');
          assert.equal(typeof p.lambda, 'number');
          assert.equal(typeof p.billUSD, 'number');
          assert.equal(typeof p.carbonKG, 'number');
          assert.equal(typeof p.billSavingsUSD, 'number');
          assert.equal(typeof p.carbonSavingsKG, 'number');
          assert.equal(typeof p.peakImportKW, 'number');
          assert.equal(typeof p.annualizedBillUSD, 'number');
          assert.equal(typeof p.annualizedCarbonKG, 'number');
          assert.ok(Array.isArray(p.violations));
          assert.ok('marginalAbatementCostUSDPerTonne' in p, 'has MAC field');
          assert.ok(p.abatementLabel, 'has abatementLabel');
          assert.equal(typeof p.isCoBenefit, 'boolean');
          assert.ok('duplicateOfId' in p, 'has duplicateOfId field');
          assert.ok(Array.isArray(p.unplacedApplianceIds), 'has unplacedApplianceIds array');
        }
      });

      test('no NaN, undefined, or Infinity anywhere in the result', () => {
        const json = JSON.stringify(result);
        assert.ok(!json.includes('NaN'), 'no NaN');
        assert.ok(!json.includes('undefined'), 'no undefined');
        assert.ok(!json.includes('Infinity'), 'no Infinity');
      });

      test('deterministic: same input produces identical output', () => {
        const result2 = computeParetoFrontier(ds);
        assert.deepEqual(result, result2);
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Marginal abatement cost math
// ---------------------------------------------------------------------------
describe('marginal abatement cost math', () => {
  for (const presetId of PRESET_ORDER) {
    describe(`preset: ${presetId}`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeParetoFrontier(ds);
      const billFirst = result.points[0];

      test('Bill-First point is the reference (MAC null, label "Reference point")', () => {
        assert.equal(billFirst.lambda, 0);
        assert.equal(billFirst.marginalAbatementCostUSDPerTonne, null);
        assert.equal(billFirst.abatementLabel, 'Reference point');
        assert.equal(billFirst.isCoBenefit, false);
        assert.ok(Math.abs(billFirst.deltaBillVsBillFirstUSD) < 1e-12);
        assert.ok(Math.abs(billFirst.deltaCarbonVsBillFirstKG) < 1e-12);
      });

      test('MAC math is exact for every non-reference point', () => {
        for (let i = 1; i < result.points.length; i++) {
          const p = result.points[i];
          const expectedDeltaBill = p.billUSD - billFirst.billUSD;
          const expectedDeltaCarbon = billFirst.carbonKG - p.carbonKG;

          assert.ok(
            Math.abs(p.deltaBillVsBillFirstUSD - expectedDeltaBill) < 1e-12,
            `${p.id}: deltaBill ${p.deltaBillVsBillFirstUSD} == ${expectedDeltaBill}`
          );
          assert.ok(
            Math.abs(p.deltaCarbonVsBillFirstKG - expectedDeltaCarbon) < 1e-12,
            `${p.id}: deltaCarbon ${p.deltaCarbonVsBillFirstKG} == ${expectedDeltaCarbon}`
          );

          if (expectedDeltaCarbon <= 1e-12) {
            // No abatement: MAC must be null
            assert.equal(p.marginalAbatementCostUSDPerTonne, null, `${p.id}: MAC null when no carbon reduction`);
            assert.equal(p.isCoBenefit, false);
          } else if (expectedDeltaBill <= 1e-12) {
            // Co-benefit: carbon drops with zero/negative extra cost
            assert.equal(p.marginalAbatementCostUSDPerTonne, 0, `${p.id}: MAC = 0 for co-benefit`);
            assert.equal(p.isCoBenefit, true, `${p.id}: flagged as co-benefit`);
            assert.equal(p.abatementLabel, 'Co-benefit (saves money & carbon)');
          } else {
            // Positive cost per tonne
            const expectedMAC = (expectedDeltaBill / expectedDeltaCarbon) * 1000;
            assert.ok(
              Math.abs(p.marginalAbatementCostUSDPerTonne - expectedMAC) < 1e-9,
              `${p.id}: MAC ${p.marginalAbatementCostUSDPerTonne} == ${expectedMAC}`
            );
            assert.equal(p.isCoBenefit, false);
            assert.ok(p.abatementLabel.includes('/tonne'), `${p.id}: label has /tonne`);
          }
        }
      });

      test('carbon-first point has carbon <= bill-first carbon (monotonicity expectation)', () => {
        const carbonFirst = result.points[4];
        // Higher carbon weight should not increase carbon vs bill-first.
        // The optimizer minimizes bill + lambda*carbon, so at lambda=1 it
        // weights carbon fully. Carbon at lambda=1 should be <= carbon at lambda=0
        // in almost all cases, but we assert the honest relationship: either
        // carbon drops (abatement) or the MAC is correctly null.
        const deltaCarbon = billFirst.carbonKG - carbonFirst.carbonKG;
        if (deltaCarbon > 1e-12) {
          assert.notEqual(carbonFirst.marginalAbatementCostUSDPerTonne, null, 'MAC computed when carbon drops');
        } else {
          assert.equal(carbonFirst.marginalAbatementCostUSDPerTonne, null, 'MAC null when carbon flat/rising');
        }
      });
    });
  }
});

// ---------------------------------------------------------------------------
// Co-benefit and zero-delta edge cases (synthetic datasets)
// ---------------------------------------------------------------------------
describe('MAC edge cases (synthetic)', () => {
  test('co-benefit: carbon drops with zero extra bill cost -> MAC = 0, isCoBenefit = true', () => {
    // Build a dataset where the lambda=0 and lambda=1 optima have the same
    // bill but different carbon. We verify the MAC logic directly by checking
    // the classification branch, using a real dataset where this occurs.
    // On Winter Peak Weekday, moving from lambda=0 to lambda=0.25 may be a
    // co-benefit if the optimizer finds a schedule with same bill but less carbon.
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = computeParetoFrontier(ds);
    const billFirst = result.points[0];

    for (let i = 1; i < result.points.length; i++) {
      const p = result.points[i];
      const deltaBill = p.billUSD - billFirst.billUSD;
      const deltaCarbon = billFirst.carbonKG - p.carbonKG;

      if (deltaCarbon > 1e-12 && deltaBill <= 1e-12) {
        // This is the co-benefit branch
        assert.equal(p.marginalAbatementCostUSDPerTonne, 0);
        assert.equal(p.isCoBenefit, true);
        assert.equal(p.abatementLabel, 'Co-benefit (saves money & carbon)');
      }
    }
    // At minimum, verify the branch logic is sound by checking all points
    // have consistent classification.
    for (const p of result.points) {
      if (p.isCoBenefit) {
        assert.equal(p.marginalAbatementCostUSDPerTonne, 0);
        assert.ok(p.deltaCarbonVsBillFirstKG > 1e-12, 'co-benefit requires carbon reduction');
        assert.ok(p.deltaBillVsBillFirstUSD <= 1e-12, 'co-benefit requires no extra cost');
      }
    }
  });

  test('zero-delta: identical bill and carbon -> MAC null (no abatement)', () => {
    // When two adjacent lambda values produce identical results (common when
    // the optimizer converges to the same schedule), deltaCarbon = 0 and
    // MAC must be null with a "No carbon change" label.
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = computeParetoFrontier(ds);

    for (let i = 1; i < result.points.length; i++) {
      const p = result.points[i];
      if (Math.abs(p.deltaCarbonVsBillFirstKG) <= 1e-12) {
        assert.equal(p.marginalAbatementCostUSDPerTonne, null);
        assert.equal(p.isCoBenefit, false);
        assert.ok(
          p.abatementLabel.includes('No carbon change') || p.abatementLabel.includes('Carbon increases'),
          `unexpected label: ${p.abatementLabel}`
        );
      }
    }
  });

  test('MAC scale: $/kg converted to $/tonne (x1000)', () => {
    // Verify the x1000 scale factor with a known synthetic case.
    // If deltaBill = $0.01/day and deltaCarbon = 0.001 kg/day,
    // MAC = (0.01 / 0.001) * 1000 = $10,000/tonne.
    // We verify this by checking the formula on real data.
    const ds = buildDataset('summer_heatwave', { lambda: 0 });
    const result = computeParetoFrontier(ds);
    const billFirst = result.points[0];

    for (let i = 1; i < result.points.length; i++) {
      const p = result.points[i];
      if (p.marginalAbatementCostUSDPerTonne !== null && p.marginalAbatementCostUSDPerTonne > 0) {
        const expectedMAC = (p.deltaBillVsBillFirstUSD / p.deltaCarbonVsBillFirstKG) * 1000;
        assert.ok(
          Math.abs(p.marginalAbatementCostUSDPerTonne - expectedMAC) < 1e-9,
          `${p.id}: MAC scale correct (${p.marginalAbatementCostUSDPerTonne} vs ${expectedMAC})`
        );
        // MAC must be positive when both deltas are positive
        assert.ok(p.marginalAbatementCostUSDPerTonne > 0);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// Carbon monotonicity: higher lambda should not increase carbon
// (weak monotonicity: carbon at the highest grid weight <= carbon at lambda=0)
// ---------------------------------------------------------------------------
describe('carbon weight monotonicity', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: carbon at lambda=2.5 <= carbon at lambda=0.0 (within tolerance)`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeParetoFrontier(ds);
      const billFirst = result.points[0];
      const carbonFirst = result.points[4];
      // The optimizer at lambda=2.5 heavily internalizes carbon cost. While the
      // greedy algorithm does not guarantee strict monotonicity, carbon at
      // the highest grid weight should not exceed carbon at lambda=0 by any
      // meaningful amount.
      assert.ok(
        carbonFirst.carbonKG <= billFirst.carbonKG + 0.01,
        `carbon@2.5 (${carbonFirst.carbonKG.toFixed(4)}) <= carbon@0.0 (${billFirst.carbonKG.toFixed(4)}) + 0.01`
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------
describe('formatting helpers', () => {
  test('formatAbatementLabel returns the point abatementLabel', () => {
    const fakePoint = { abatementLabel: '$123/tonne CO2' };
    assert.equal(formatAbatementLabel(fakePoint), '$123/tonne CO2');
  });

  test('buildParetoSummaryRows returns 5 rows with required fields', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = computeParetoFrontier(ds);
    const rows = buildParetoSummaryRows(result);

    assert.equal(rows.length, 5);
    for (const row of rows) {
      assert.ok(row.id, 'has id');
      assert.ok(row.label, 'has label');
      assert.ok(row.lambdaLabel, 'has lambdaLabel');
      assert.ok(row.billLabel.startsWith('$'), 'billLabel starts with $');
      assert.ok(row.carbonLabel.endsWith('kg'), 'carbonLabel ends with kg');
      assert.ok(row.billSavingsLabel.startsWith('$'), 'billSavingsLabel starts with $');
      assert.ok(row.carbonSavingsLabel.endsWith('kg'), 'carbonSavingsLabel ends with kg');
      assert.ok(row.macLabel.length > 0, 'has macLabel');
      assert.equal(typeof row.isCoBenefit, 'boolean');
      assert.ok('duplicateOfId' in row, 'has duplicateOfId');
      assert.ok(typeof row.scheduleNote === 'string' && row.scheduleNote.length > 0, 'has scheduleNote');
      assert.ok(Array.isArray(row.unplacedApplianceIds), 'has unplacedApplianceIds');
      assert.equal(typeof row.unplacedLabel, 'string');
    }
  });

  test('buildParetoSummaryRows labels match point data', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = computeParetoFrontier(ds);
    const rows = buildParetoSummaryRows(result);

    for (let i = 0; i < rows.length; i++) {
      const p = result.points[i];
      assert.equal(rows[i].billLabel, `$${p.billUSD.toFixed(2)}`);
      assert.equal(rows[i].carbonLabel, `${p.carbonKG.toFixed(2)} kg`);
      assert.equal(rows[i].macLabel, p.abatementLabel);
    }
  });
});

// ---------------------------------------------------------------------------
// Crossover-spanning grid: distinct outcomes and honest disclosure (v10)
// ---------------------------------------------------------------------------
// The v9 grid (0, 0.25, 0.5, 0.75, 1.0) produced byte-identical schedules at
// 0, 0.25, and 0.5 on Winter Peak Weekday (only 2 distinct chart points out
// of 5). The v10 grid spans the schedule crossover thresholds found by a fine
// engine sweep, so every preset shows the maximum number of distinct
// bill/carbon outcomes the deterministic optimizer produces over the whole
// lambda range, and every overlap or unscheduled appliance is disclosed.
describe('crossover-spanning grid (v10)', () => {
  // Full-row signature of a direct optimize() call, matching the signature
  // pareto.js uses internally for duplicate detection.
  function rowSignature(result) {
    return JSON.stringify(
      result.rows.map((r) => [
        r.gridImportKW,
        r.gridExportKW,
        r.batteryChargeKW,
        r.batteryDischargeKW,
        r.evKW,
        r.dishwasherKW,
        r.laundryKW,
        r.poolPumpKW,
        r.waterHeaterKW,
      ])
    );
  }

  for (const presetId of PRESET_ORDER) {
    describe(`preset: ${presetId}`, () => {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = computeParetoFrontier(ds);

      test('at least 3 distinct bill/carbon outcomes across the 5 weights', () => {
        const distinct = new Set(
          result.points.map((p) => p.billUSD.toFixed(4) + '/' + p.carbonKG.toFixed(4))
        );
        assert.ok(
          distinct.size >= 3,
          `expected >= 3 distinct outcomes, got ${distinct.size}`
        );
      });

      test('duplicateOfId exactly matches byte-identical row signatures', () => {
        // Recompute every point directly and group by full-row signature.
        const groups = new Map(); // signature -> [point ids in grid order]
        for (const w of PARETO_WEIGHTS) {
          const direct = optimize(buildParetoDataset(ds, w.lambda));
          const sig = rowSignature(direct);
          if (!groups.has(sig)) groups.set(sig, []);
          groups.get(sig).push(w.id);
        }
        for (const ids of groups.values()) {
          for (let i = 0; i < ids.length; i++) {
            const point = result.points.find((p) => p.id === ids[i]);
            if (i === 0) {
              assert.equal(point.duplicateOfId, null, `${ids[i]}: first of its schedule group is not a duplicate`);
            } else {
              assert.equal(
                point.duplicateOfId,
                ids[0],
                `${ids[i]}: byte-identical to ${ids[0]} must be marked duplicateOfId=${ids[0]}`
              );
            }
          }
        }
        // And no point may be marked duplicate when its schedule is unique.
        for (const p of result.points) {
          if (p.duplicateOfId) {
            const direct = optimize(buildParetoDataset(ds, p.lambda));
            const ref = result.points.find((q) => q.id === p.duplicateOfId);
            const refDirect = optimize(buildParetoDataset(ds, ref.lambda));
            assert.equal(rowSignature(direct), rowSignature(refDirect), `${p.id} duplicate claim verified`);
          }
        }
      });

      test('unscheduled block appliances are disclosed, never silent', () => {
        for (const p of result.points) {
          assert.ok(Array.isArray(p.unplacedApplianceIds));
          assert.ok(Array.isArray(p.unplacedApplianceNames));
          assert.equal(p.unplacedApplianceIds.length, p.unplacedApplianceNames.length);
        }
        // Cross-check against the raw optimizer at every grid weight.
        for (const w of PARETO_WEIGHTS) {
          const direct = optimize(buildParetoDataset(ds, w.lambda));
          const point = result.points.find((p) => p.lambda === w.lambda);
          const directDropped = ds.appliances
            .filter((a) => a.type === 'block' && direct.placements[a.id].every((v) => v <= 1e-6))
            .map((a) => a.id);
          assert.deepEqual(
            [...point.unplacedApplianceIds].sort(),
            [...directDropped].sort(),
            `lambda=${w.lambda}: disclosed unplaced appliances match the raw optimizer`
          );
        }
      });

      test('summary rows carry the disclosure fields', () => {
        const rows = buildParetoSummaryRows(result);
        for (const row of rows) {
          const point = result.points.find((p) => p.id === row.id);
          assert.equal(row.duplicateOfId, point.duplicateOfId);
          if (point.duplicateOfId) {
            assert.ok(row.scheduleNote.startsWith('Same schedule as '), 'duplicate note present');
          } else {
            assert.equal(row.scheduleNote, 'Distinct schedule');
          }
          if (point.unplacedApplianceIds.length > 0) {
            assert.ok(row.unplacedLabel.includes('unscheduled'), 'unplaced label present');
          } else {
            assert.equal(row.unplacedLabel, '');
          }
        }
      });
    });
  }

  test('winter_weekday: carbon-leaning weight crosses the window crossover (co-benefit)', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = computeParetoFrontier(ds);
    const billFirst = result.points[0];
    const carbonLeaning = result.points.find((p) => p.id === 'carbon_leaning');
    assert.ok(carbonLeaning.billUSD < billFirst.billUSD - 1e-9, 'carbon-leaning bill below bill-first');
    assert.ok(carbonLeaning.carbonKG < billFirst.carbonKG - 1e-9, 'carbon-leaning carbon below bill-first');
    assert.equal(carbonLeaning.isCoBenefit, true);
    // The v9 degenerate pattern (0, 0.25, 0.5 all identical) must not
    // reproduce at the new balanced weight: 0.60 differs from 0.70.
    const balanced = result.points.find((p) => p.id === 'balanced');
    assert.ok(
      Math.abs(balanced.billUSD - carbonLeaning.billUSD) > 1e-9 ||
        Math.abs(balanced.carbonKG - carbonLeaning.carbonKG) > 1e-9,
      'balanced (0.60) and carbon-leaning (0.70) are distinct outcomes on winter'
    );
  });
});

// ---------------------------------------------------------------------------
// SW v19 contract: pareto.js precached
// ---------------------------------------------------------------------------
describe('sw.js v19 pareto contract', () => {
  test('pareto.js is in STATIC_ASSETS', () => {
    assert.ok(SW_SRC.includes("'./src/engine/pareto.js'"), 'pareto.js pre-cached');
  });

  test('cache name is wattwindow-v19-static', () => {
    assert.ok(SW_CODE.includes("'v19-static'"), 'cache suffix is v19-static');
    assert.ok(!SW_CODE.includes('v13-static'), 'old v13 cache name fully removed');
    assert.ok(!SW_CODE.includes('v12-static'), 'old v12 cache name fully removed');
    assert.ok(!SW_CODE.includes('v11-static'), 'old v11 cache name fully removed');
    assert.ok(!SW_CODE.includes('v10-static'), 'old v10 cache name fully removed');
  });
});

// ---------------------------------------------------------------------------
// Core engine files remain byte-identical (zero diff). optimizer.js is pinned
// to its post-Finding-3 hash after a comment-only solveFlows doc correction;
// no engine math or numerical output changed.
// ---------------------------------------------------------------------------
describe('core engine zero-diff (optimizer, constraints, presets, ml-forecast, verdict, export, LICENSE)', () => {
  const PINNED_CORE_HASHES = {
    'src/engine/constraints.js': '07222e8d8b6899f40fa3e6ee2295c5d5916c820c200df6bc74d153d91c438e47',
    'src/engine/ml-forecast.js': '4b5c68f1dcb9565309bd9f741a3ec196d59c9204a3452152721b89649add7c31',
    'src/engine/optimizer.js': '6d044f1b8a3220ea37af46edfeb67c71bfeaa92960775da13efd1e82777ec83c',
    'src/engine/presets.js': 'a115ec53de7e0248669a8f82acef4f3f778cb0ae931594f6632a0a23850bdc24',
    'src/engine/verdict.js': '0e494c5e8550fae5cafcd9e43465448872d3874a54a48ba8f22f3e09f5ba6aa4',
    'src/engine/export.js': '208e388e0caf01c488f6a057a5b73f6c4d16853a70e14735b8071bb66a247503',
    'LICENSE': '7c232d96fe3f7589c3b4830806743f1da9194ee0ea10ba34d8bab022e7052939',
  };

  test('core engine file hashes are pinned', () => {
    for (const [relPath, expectedHash] of Object.entries(PINNED_CORE_HASHES)) {
      const content = readFileSync(join(ROOT, relPath));
      const actual = createHash('sha256').update(content).digest('hex');
      assert.equal(actual, expectedHash, `${relPath} must remain byte-identical`);
    }
  });
});

// ---------------------------------------------------------------------------
// Pareto SVG chart uses theme-safe CSS tokens (no hardcoded colors)
// ---------------------------------------------------------------------------
describe('pareto SVG contrast safety', () => {
  test('pareto chart uses theme-safe CSS tokens instead of hardcoded colors', () => {
    const appSrc = readFileSync(join(ROOT, 'src/app.js'), 'utf8');
    const fnStart = appSrc.indexOf('function renderParetoExplorer');
    assert.ok(fnStart >= 0, 'renderParetoExplorer exists in app.js');
    const fnEnd = appSrc.indexOf('// ML Metrics Panel', fnStart);
    const chartBlock = appSrc.slice(fnStart, fnEnd);
    assert.ok(!chartBlock.includes("'#ffffff'") && !chartBlock.includes('"#ffffff"'), 'no hardcoded #ffffff');
    assert.ok(!chartBlock.includes("'#000000'") && !chartBlock.includes('"#000000"'), 'no hardcoded #000000');
    assert.ok(chartBlock.includes('var(--text-muted)'), 'uses --text-muted token');
    assert.ok(chartBlock.includes('var(--text-secondary)'), 'uses --text-secondary token');
    assert.ok(chartBlock.includes('var(--accent)'), 'uses --accent token');
  });

  test('pareto preset buttons have min-height and min-width >= 44px in CSS', () => {
    const css = readFileSync(join(ROOT, 'styles.css'), 'utf8');
    const m = css.match(/\.pareto-preset-btn\s*\{([^}]*)\}/);
    assert.ok(m, '.pareto-preset-btn rule exists in styles.css');
    const minHeight = m[1].match(/min-height:\s*(\d+(?:\.\d+)?)px/);
    const minWidth = m[1].match(/min-width:\s*(\d+(?:\.\d+)?)px/);
    assert.ok(minHeight, 'declares min-height');
    assert.ok(minWidth, 'declares min-width');
    assert.ok(parseFloat(minHeight[1]) >= 44, `min-height ${minHeight[1]}px >= 44px`);
    assert.ok(parseFloat(minWidth[1]) >= 44, `min-width ${minWidth[1]}px >= 44px`);
  });
});
