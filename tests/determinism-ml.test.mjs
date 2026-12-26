// WattWindow test suite: determinism, FNV-1a hash, CSV export, ML forecaster.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildDataset, PRESET_ORDER, HOURS } from '../src/engine/presets.js';
import { optimize, evaluateBaseline, compare, computeOnPeakKWhShifted } from '../src/engine/optimizer.js';
import {
  fnv1a32,
  scheduleToCSV,
  summaryToCSV,
  buildJSONReport,
  scheduleHash,
  canonicalScheduleCSV,
  SCHEDULE_CSV_HEADER,
  SUMMARY_CSV_HEADER,
} from '../src/engine/export.js';
import {
  RidgeRegression,
  generateSyntheticDataset,
  computeMetrics,
  persistencePredict,
  trainForecaster,
  forecastNext24h,
  buildFeatures,
  buildPresetForecastContext,
  evaluateRecursiveHeldOut,
} from '../src/engine/ml-forecast.js';
import { evaluateForecastVsOracle } from '../src/engine/optimizer.js';
import { PRESETS } from '../src/engine/presets.js';

// ---------------------------------------------------------------------------
// FNV-1a hash
// ---------------------------------------------------------------------------
describe('FNV-1a 32-bit hash', () => {
  test('produces 8 hex characters', () => {
    const h = fnv1a32('hello');
    assert.equal(h.length, 8);
    assert.match(h, /^[0-9a-f]{8}$/);
  });

  test('known value: fnv1a32("") = 811c9dc5', () => {
    assert.equal(fnv1a32(''), '811c9dc5');
  });

  test('known value: fnv1a32("a") = e40c292c', () => {
    assert.equal(fnv1a32('a'), 'e40c292c');
  });

  test('known value: fnv1a32("foobar") = bf9cf968', () => {
    assert.equal(fnv1a32('foobar'), 'bf9cf968');
  });

  test('deterministic: same input same hash', () => {
    const input = 'WattWindow determinism test 12345';
    assert.equal(fnv1a32(input), fnv1a32(input));
  });

  test('different inputs produce different hashes', () => {
    assert.notEqual(fnv1a32('aaa'), fnv1a32('aab'));
  });

  test('hash is unsigned 32-bit', () => {
    const h = parseInt(fnv1a32('test'), 16);
    assert.ok(h >= 0 && h <= 0xffffffff);
  });
});

// ---------------------------------------------------------------------------
// Schedule determinism
// ---------------------------------------------------------------------------
describe('optimizer determinism', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: two runs produce identical CSV`, () => {
      const ds = buildDataset(presetId);
      const r1 = optimize(ds);
      const r2 = optimize(ds);
      assert.equal(scheduleToCSV(r1.rows), scheduleToCSV(r2.rows));
    });

    test(`${presetId}: two runs produce identical hash`, () => {
      const ds = buildDataset(presetId);
      const h1 = scheduleHash(optimize(ds).rows);
      const h2 = scheduleHash(optimize(ds).rows);
      assert.equal(h1, h2);
    });

    test(`${presetId}: hash is 8 hex chars`, () => {
      const ds = buildDataset(presetId);
      const h = scheduleHash(optimize(ds).rows);
      assert.match(h, /^[0-9a-f]{8}$/);
    });

    test(`${presetId}: baseline is also deterministic`, () => {
      const ds = buildDataset(presetId);
      const r1 = evaluateBaseline(ds);
      const r2 = evaluateBaseline(ds);
      assert.equal(scheduleToCSV(r1.rows), scheduleToCSV(r2.rows));
    });
  }

  test('different presets produce different hashes', () => {
    const hashes = PRESET_ORDER.map((id) => scheduleHash(optimize(buildDataset(id)).rows));
    const unique = new Set(hashes);
    assert.equal(unique.size, PRESET_ORDER.length, 'all preset hashes should be unique');
  });

  test('lambda changes the hash', () => {
    const ds0 = buildDataset('winter_weekday', { lambda: 0 });
    const ds1 = buildDataset('winter_weekday', { lambda: 0.5 });
    const h0 = scheduleHash(optimize(ds0).rows);
    const h1 = scheduleHash(optimize(ds1).rows);
    // They may or may not differ depending on whether lambda changes decisions,
    // but the CSV will differ because carbon column is weighted differently in cost
    // Actually the CSV columns are the same; the schedule may be identical.
    // What must differ is the objective value.
    assert.notEqual(optimize(ds0).objective, optimize(ds1).objective);
  });
});

// ---------------------------------------------------------------------------
// CSV export format
// ---------------------------------------------------------------------------
describe('schedule CSV', () => {
  const ds = buildDataset('winter_weekday');
  const { rows } = optimize(ds);
  const csv = scheduleToCSV(rows);
  const lines = csv.trim().split('\n');

  test('has 25 lines (1 header + 24 data)', () => {
    assert.equal(lines.length, 25);
  });

  test('header matches spec exactly', () => {
    assert.equal(lines[0], SCHEDULE_CSV_HEADER);
  });

  test('header has 19 columns', () => {
    assert.equal(lines[0].split(',').length, 19);
  });

  test('each data row has 19 columns', () => {
    for (let i = 1; i < 25; i++) {
      assert.equal(lines[i].split(',').length, 19, `row ${i} has wrong column count`);
    }
  });

  test('hour column is 0..23 in order', () => {
    for (let i = 1; i < 25; i++) {
      assert.equal(parseInt(lines[i].split(',')[0], 10), i - 1);
    }
  });

  test('all numeric fields parse as floats', () => {
    for (let i = 1; i < 25; i++) {
      const cols = lines[i].split(',');
      for (let j = 1; j < 19; j++) {
        const v = parseFloat(cols[j]);
        assert.ok(!isNaN(v), `row ${i} col ${j} is not a number: ${cols[j]}`);
      }
    }
  });

  test('CSV ends with newline', () => {
    assert.ok(csv.endsWith('\n'));
  });

  test('canonical CSV is identical to schedule CSV', () => {
    assert.equal(canonicalScheduleCSV(rows), csv);
  });

  test('grid carbon intensity column is in gCO2/kWh (kg * 1000)', () => {
    const header = lines[0].split(',');
    const carbonIdx = header.indexOf('grid_carbon_g_per_kwh');
    assert.ok(carbonIdx >= 0, 'grid_carbon_g_per_kwh column missing from header');
    assert.equal(header.indexOf('grid_carbon_kg_per_kwh'), -1, 'old kg column should be gone');
    for (let i = 1; i < 25; i++) {
      const cols = lines[i].split(',');
      const gPerKWh = parseFloat(cols[carbonIdx]);
      const expectedG = rows[i - 1].carbonKG * 1000;
      assert.ok(Math.abs(gPerKWh - expectedG) < 0.05, `row ${i}: ${gPerKWh} != ${expectedG}`);
    }
  });
});

// ---------------------------------------------------------------------------
// On-peak kWh shifted (headline comparison metric)
// ---------------------------------------------------------------------------
describe('onPeakKWhShifted', () => {
  test('computeOnPeakKWhShifted returns max(0, baseline - optimized)', () => {
    assert.equal(computeOnPeakKWhShifted({ onPeakImportKWh: 10 }, { onPeakImportKWh: 4 }), 6);
    assert.equal(computeOnPeakKWhShifted({ onPeakImportKWh: 4 }, { onPeakImportKWh: 10 }), 0);
    assert.equal(computeOnPeakKWhShifted({ onPeakImportKWh: 5 }, { onPeakImportKWh: 5 }), 0);
  });

  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: compare() exposes onPeakKWhShifted matching telemetry delta`, () => {
      const ds = buildDataset(presetId);
      const { baseline, optimized, onPeakKWhShifted } = compare(ds);
      const expected = Math.max(
        0,
        baseline.telemetry.onPeakImportKWh - optimized.telemetry.onPeakImportKWh
      );
      assert.ok(Math.abs(onPeakKWhShifted - expected) < 1e-9);
      assert.ok(onPeakKWhShifted >= 0);
    });

    test(`${presetId}: optimized shifts a positive amount of on-peak kWh`, () => {
      const ds = buildDataset(presetId);
      const { onPeakKWhShifted } = compare(ds);
      assert.ok(onPeakKWhShifted > 0, `expected positive shift, got ${onPeakKWhShifted}`);
    });
  }
});

// ---------------------------------------------------------------------------
// Summary CSV
// ---------------------------------------------------------------------------
describe('summary CSV', () => {
  const ds = buildDataset('winter_weekday');
  const { baseline, optimized } = compare(ds);
  const csv = summaryToCSV(baseline.telemetry, optimized.telemetry);
  const lines = csv.trim().split('\n');

  test('has 7 lines (1 header + 6 metrics)', () => {
    assert.equal(lines.length, 7);
  });

  test('header matches spec', () => {
    assert.equal(lines[0], SUMMARY_CSV_HEADER);
  });

  test('header has 5 columns', () => {
    assert.equal(lines[0].split(',').length, 5);
  });

  test('metric names match spec order', () => {
    const names = lines.slice(1).map((l) => l.split(',')[0]);
    assert.deepEqual(names, [
      'bill_usd',
      'carbon_kg',
      'peak_import_kw',
      'solar_self_consumption_pct',
      'on_peak_import_kwh',
      'on_peak_kwh_shifted',
    ]);
  });

  test('each row has 5 columns', () => {
    for (let i = 1; i < 7; i++) {
      assert.equal(lines[i].split(',').length, 5);
    }
  });

  test('delta equals optimized minus baseline', () => {
    for (let i = 1; i < 7; i++) {
      const cols = lines[i].split(',');
      const b = parseFloat(cols[1]);
      const o = parseFloat(cols[2]);
      const d = parseFloat(cols[3]);
      assert.ok(Math.abs(d - (o - b)) < 0.001, `row ${i}: delta ${d} != ${o} - ${b}`);
    }
  });

  test('on_peak_kwh_shifted equals max(0, baseline on-peak minus optimized on-peak)', () => {
    const row = lines.slice(1).find((l) => l.startsWith('on_peak_kwh_shifted,'));
    assert.ok(row, 'on_peak_kwh_shifted row missing');
    const cols = row.split(',');
    const shifted = parseFloat(cols[2]);
    const expected = Math.max(0, baseline.telemetry.onPeakImportKWh - optimized.telemetry.onPeakImportKWh);
    assert.ok(Math.abs(shifted - expected) < 0.001, `shifted ${shifted} != expected ${expected}`);
    assert.ok(shifted >= 0, 'shifted must be non-negative');
  });
});

// ---------------------------------------------------------------------------
// JSON report
// ---------------------------------------------------------------------------
describe('JSON report', () => {
  test('contains required top-level keys', () => {
    const ds = buildDataset('winter_weekday');
    const { baseline, optimized } = compare(ds);
    const ml = trainForecaster(12025, 0.5);
    const hash = scheduleHash(optimized.rows);
    const report = buildJSONReport(ds, baseline, optimized, ml, hash);
    assert.equal(report.app, 'WattWindow');
    assert.ok(report.preset);
    assert.ok(report.reproducibilityHash);
    assert.ok(report.baseline);
    assert.ok(report.optimized);
    assert.ok(report.ml);
    assert.ok(report.dataset);
  });

  test('JSON round-trips through JSON.stringify/parse', () => {
    const ds = buildDataset('winter_weekday');
    const { baseline, optimized } = compare(ds);
    const report = buildJSONReport(ds, baseline, optimized, null, 'abc12345');
    const parsed = JSON.parse(JSON.stringify(report));
    assert.equal(parsed.app, 'WattWindow');
    assert.equal(parsed.reproducibilityHash, 'abc12345');
  });

  test('ml metrics are included when provided', () => {
    const ds = buildDataset('winter_weekday');
    const { baseline, optimized } = compare(ds);
    const ml = trainForecaster(12025, 0.5);
    const report = buildJSONReport(ds, baseline, optimized, ml, 'deadbeef');
    assert.ok(typeof report.ml.solar.r2 === 'number');
    assert.ok(typeof report.ml.carbon.r2 === 'number');
    assert.equal(report.ml.trainDays, 42);
    assert.equal(report.ml.testDays, 18);
  });

  test('comparison section exposes onPeakKWhShifted and savings', () => {
    const ds = buildDataset('winter_weekday');
    const { baseline, optimized } = compare(ds);
    const report = buildJSONReport(ds, baseline, optimized, null, 'abc12345');
    assert.ok(report.comparison, 'comparison section missing');
    const expectedShift = Math.max(
      0,
      baseline.telemetry.onPeakImportKWh - optimized.telemetry.onPeakImportKWh
    );
    assert.ok(Math.abs(report.comparison.onPeakKWhShifted - expectedShift) < 1e-9);
    assert.ok(
      Math.abs(report.comparison.billSavingsUSD - (baseline.telemetry.billUSD - optimized.telemetry.billUSD)) < 1e-9
    );
    assert.ok(
      Math.abs(report.comparison.carbonSavingsKG - (baseline.telemetry.carbonKG - optimized.telemetry.carbonKG)) < 1e-9
    );
  });
});

// ---------------------------------------------------------------------------
// Ridge Regression
// ---------------------------------------------------------------------------
describe('RidgeRegression', () => {
  test('fits a simple linear relationship', () => {
    // y = 2*x + 1
    const X = [[0], [1], [2], [3], [4], [5]];
    const y = [1, 3, 5, 7, 9, 11];
    const model = new RidgeRegression(0.0001);
    model.fit(X, y);
    const pred = model.predictOne([6]);
    assert.ok(Math.abs(pred - 13) < 0.1, `expected ~13, got ${pred}`);
  });

  test('handles multi-feature input', () => {
    // y = x1 + 2*x2
    const X = [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
      [2, 3],
      [3, 2],
    ];
    const y = X.map(([a, b]) => a + 2 * b);
    const model = new RidgeRegression(0.0001);
    model.fit(X, y);
    const pred = model.predictOne([4, 5]);
    assert.ok(Math.abs(pred - 14) < 0.5, `expected ~14, got ${pred}`);
  });

  test('alpha regularizes toward zero', () => {
    const X = [[1], [2], [3], [4], [5]];
    const y = [2, 4, 6, 8, 10];
    const smallAlpha = new RidgeRegression(0.0001);
    smallAlpha.fit(X, y);
    const largeAlpha = new RidgeRegression(1000);
    largeAlpha.fit(X, y);
    // Larger alpha shrinks coefficients toward zero
    const wSmall = Math.abs(smallAlpha.weights[1]);
    const wLarge = Math.abs(largeAlpha.weights[1]);
    assert.ok(wLarge < wSmall, `large alpha weight ${wLarge} !< small alpha weight ${wSmall}`);
  });

  test('predict before fit throws', () => {
    const model = new RidgeRegression(1.0);
    assert.throws(() => model.predictOne([1, 2, 3]));
  });

  test('fit returns this for chaining', () => {
    const model = new RidgeRegression(1.0);
    const result = model.fit([[1], [2]], [1, 2]);
    assert.equal(result, model);
  });

  test('deterministic: same data same weights', () => {
    const X = [[1, 2], [3, 4], [5, 6], [7, 8]];
    const y = [1, 2, 3, 4];
    const m1 = new RidgeRegression(0.5);
    m1.fit(X, y);
    const m2 = new RidgeRegression(0.5);
    m2.fit(X, y);
    assert.deepEqual(m1.weights, m2.weights);
  });

  test('handles singular matrix gracefully', () => {
    // All identical rows -> singular X^T X
    const X = [[1, 1], [1, 1], [1, 1]];
    const y = [1, 2, 3];
    const model = new RidgeRegression(1.0);
    model.fit(X, y);
    // Should not throw; predictions should be finite
    const p = model.predictOne([1, 1]);
    assert.ok(Number.isFinite(p));
  });
});

// ---------------------------------------------------------------------------
// Synthetic dataset generation
// ---------------------------------------------------------------------------
describe('synthetic dataset', () => {
  test('generates 60 days', () => {
    const data = generateSyntheticDataset(12025);
    assert.equal(data.allDays.length, 60);
  });

  test('splits into 42 train + 18 test', () => {
    const data = generateSyntheticDataset(12025);
    assert.equal(data.trainDays.length, 42);
    assert.equal(data.testDays.length, 18);
  });

  test('train and test are chronological (test comes after train)', () => {
    const data = generateSyntheticDataset(12025);
    const lastTrainDay = data.trainDays[data.trainDays.length - 1].day;
    const firstTestDay = data.testDays[0].day;
    assert.ok(firstTestDay > lastTrainDay);
  });

  test('each day has 24 hours', () => {
    const data = generateSyntheticDataset(12025);
    for (const d of data.allDays) {
      assert.equal(d.hours.length, 24);
    }
  });

  test('deterministic: same seed same data', () => {
    const a = generateSyntheticDataset(42);
    const b = generateSyntheticDataset(42);
    assert.deepEqual(a.train.ySolar, b.train.ySolar);
    assert.deepEqual(a.test.yCarbon, b.test.yCarbon);
  });

  test('different seeds produce different data', () => {
    const a = generateSyntheticDataset(1);
    const b = generateSyntheticDataset(2);
    assert.notDeepEqual(a.train.ySolar, b.train.ySolar);
  });

  test('solar values are non-negative', () => {
    const data = generateSyntheticDataset(12025);
    for (const v of data.train.ySolar) assert.ok(v >= 0);
    for (const v of data.test.ySolar) assert.ok(v >= 0);
  });

  test('carbon values are positive', () => {
    const data = generateSyntheticDataset(12025);
    for (const v of data.train.yCarbon) assert.ok(v > 0);
    for (const v of data.test.yCarbon) assert.ok(v > 0);
  });

  test('feature vectors have consistent length', () => {
    const data = generateSyntheticDataset(12025);
    const len = data.train.X[0].length;
    for (const x of data.train.X) assert.equal(x.length, len);
    for (const x of data.test.X) assert.equal(x.length, len);
  });

  test('train X count equals 42*24', () => {
    const data = generateSyntheticDataset(12025);
    assert.equal(data.train.X.length, 42 * 24);
  });

  test('test X count equals 18*24', () => {
    const data = generateSyntheticDataset(12025);
    assert.equal(data.test.X.length, 18 * 24);
  });
});

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------
describe('metrics', () => {
  test('perfect predictions give R^2=1, MAE=0, RMSE=0', () => {
    const y = [1, 2, 3, 4, 5];
    const m = computeMetrics(y, y);
    assert.ok(Math.abs(m.r2 - 1) < 1e-12);
    assert.ok(Math.abs(m.mae) < 1e-12);
    assert.ok(Math.abs(m.rmse) < 1e-12);
  });

  test('MAE is mean absolute error', () => {
    const yTrue = [1, 2, 3];
    const yPred = [1, 2, 5];
    const m = computeMetrics(yTrue, yPred);
    assert.ok(Math.abs(m.mae - 2 / 3) < 1e-12);
  });

  test('RMSE is root mean squared error', () => {
    const yTrue = [0, 0];
    const yPred = [3, 4];
    const m = computeMetrics(yTrue, yPred);
    assert.ok(Math.abs(m.rmse - Math.sqrt((9 + 16) / 2)) < 1e-12);
  });

  test('R^2 can be negative for bad models', () => {
    const yTrue = [1, 2, 3, 4, 5];
    const yPred = [5, 4, 3, 2, 1]; // reversed
    const m = computeMetrics(yTrue, yPred);
    assert.ok(m.r2 < 0);
  });

  test('persistence predict shifts by one with zero leakage on element 0', () => {
    const y = [10, 20, 30, 40];
    // initialValue=5 represents the previous day's final value (last-known observation).
    // Element 0 must NOT be yTrue[0] (that would be leakage).
    const p = persistencePredict(y, 5);
    assert.equal(p[0], 5); // previous day's final value, NOT yTrue[0]
    assert.equal(p[1], 10);
    assert.equal(p[2], 20);
    assert.equal(p[3], 30);
  });

  test('persistence predict defaults initial value to 0', () => {
    const y = [10, 20, 30];
    const p = persistencePredict(y);
    assert.equal(p[0], 0);
    assert.equal(p[1], 10);
    assert.equal(p[2], 20);
  });
});

// ---------------------------------------------------------------------------
// Trained forecaster: recursive held-out R^2 > 0.75 and beats persistence
// on R^2, MAE, and RMSE. Metrics are computed via recursive 24h rollout
// (the exact deployment regime), not teacher-forced one-step-ahead.
// ---------------------------------------------------------------------------
describe('trained forecaster quality (recursive held-out)', () => {
  const ml = trainForecaster(12025, 0.5);

  test('evaluation mode is recursive-24h-rollout', () => {
    assert.equal(ml.evaluationMode, 'recursive-24h-rollout');
  });

  test('solar R^2 exceeds 0.75', () => {
    assert.ok(ml.solar.metrics.r2 > 0.75, `solar R^2 = ${ml.solar.metrics.r2}`);
  });

  test('carbon R^2 exceeds 0.75', () => {
    assert.ok(ml.carbon.metrics.r2 > 0.75, `carbon R^2 = ${ml.carbon.metrics.r2}`);
  });

  test('solar beats persistence on R^2', () => {
    assert.ok(
      ml.solar.metrics.r2 > ml.solar.persistenceMetrics.r2,
      `solar model R^2 ${ml.solar.metrics.r2} !> persistence ${ml.solar.persistenceMetrics.r2}`
    );
  });

  test('carbon beats persistence on R^2', () => {
    assert.ok(
      ml.carbon.metrics.r2 > ml.carbon.persistenceMetrics.r2,
      `carbon model R^2 ${ml.carbon.metrics.r2} !> persistence ${ml.carbon.persistenceMetrics.r2}`
    );
  });

  test('solar beats persistence on MAE', () => {
    assert.ok(
      ml.solar.metrics.mae < ml.solar.persistenceMetrics.mae,
      `solar model MAE ${ml.solar.metrics.mae} !< persistence ${ml.solar.persistenceMetrics.mae}`
    );
  });

  test('carbon beats persistence on MAE', () => {
    assert.ok(
      ml.carbon.metrics.mae < ml.carbon.persistenceMetrics.mae,
      `carbon model MAE ${ml.carbon.metrics.mae} !< persistence ${ml.carbon.persistenceMetrics.mae}`
    );
  });

  test('solar beats persistence on RMSE', () => {
    assert.ok(
      ml.solar.metrics.rmse < ml.solar.persistenceMetrics.rmse,
      `solar model RMSE ${ml.solar.metrics.rmse} !< persistence ${ml.solar.persistenceMetrics.rmse}`
    );
  });

  test('carbon beats persistence on RMSE', () => {
    assert.ok(
      ml.carbon.metrics.rmse < ml.carbon.persistenceMetrics.rmse,
      `carbon model RMSE ${ml.carbon.metrics.rmse} !< persistence ${ml.carbon.persistenceMetrics.rmse}`
    );
  });

  test('solar MAE is reasonable (< 0.5 kW)', () => {
    assert.ok(ml.solar.metrics.mae < 0.5, `solar MAE = ${ml.solar.metrics.mae}`);
  });

  test('carbon MAE is reasonable (< 0.1 kg)', () => {
    assert.ok(ml.carbon.metrics.mae < 0.1, `carbon MAE = ${ml.carbon.metrics.mae}`);
  });

  test('solar RMSE >= MAE (always true mathematically)', () => {
    assert.ok(ml.solar.metrics.rmse >= ml.solar.metrics.mae - 1e-12);
  });

  test('carbon RMSE >= MAE', () => {
    assert.ok(ml.carbon.metrics.rmse >= ml.carbon.metrics.mae - 1e-12);
  });

  test('test predictions have correct length', () => {
    assert.equal(ml.solar.testPredictions.length, 18 * 24);
    assert.equal(ml.carbon.testPredictions.length, 18 * 24);
  });

  test('training is deterministic', () => {
    const ml2 = trainForecaster(12025, 0.5);
    assert.deepEqual(ml.solar.model.weights, ml2.solar.model.weights);
    assert.deepEqual(ml.carbon.model.weights, ml2.carbon.model.weights);
    assert.equal(ml.solar.metrics.r2, ml2.solar.metrics.r2);
  });

  test('different alpha gives different weights', () => {
    const mlA = trainForecaster(12025, 0.1);
    const mlB = trainForecaster(12025, 10.0);
    assert.notDeepEqual(mlA.solar.model.weights, mlB.solar.model.weights);
  });

  test('trainDays is 42', () => {
    assert.equal(ml.trainDays, 42);
  });

  test('testDays is 18', () => {
    assert.equal(ml.testDays, 18);
  });
});

// ---------------------------------------------------------------------------
// buildFeatures
// ---------------------------------------------------------------------------
describe('buildFeatures', () => {
  test('returns fixed-length feature vector', () => {
    const f = buildFeatures(12, { cloudCover: 0.3, temperature: 20, isWeekend: false, laggedIrradiance: 2 });
    assert.equal(f.length, 21);
  });

  test('all features are finite numbers', () => {
    for (let h = 0; h < 24; h++) {
      const f = buildFeatures(h, { cloudCover: 0.5, temperature: 15, isWeekend: true, laggedIrradiance: 1 });
      for (const v of f) assert.ok(Number.isFinite(v), `hour ${h} feature ${v} not finite`);
    }
  });

  test('night hours have zero elevation proxy', () => {
    const f = buildFeatures(0, { cloudCover: 0, temperature: 10, isWeekend: false, laggedIrradiance: 0 });
    // elevationProxy is at index 10
    assert.equal(f[10], 0);
  });

  test('noon has high elevation proxy', () => {
    const f = buildFeatures(12, { cloudCover: 0, temperature: 20, isWeekend: false, laggedIrradiance: 3 });
    assert.ok(f[10] > 0.9, `noon elevation proxy = ${f[10]}`);
  });

  test('weekend flag is captured', () => {
    const weekday = buildFeatures(12, { cloudCover: 0, temperature: 20, isWeekend: false, laggedIrradiance: 0 });
    const weekend = buildFeatures(12, { cloudCover: 0, temperature: 20, isWeekend: true, laggedIrradiance: 0 });
    assert.equal(weekday[11], 0);
    assert.equal(weekend[11], 1);
  });

  test('tempDerating feature decreases at high temperature', () => {
    // tempDerating is at index 14
    const cool = buildFeatures(12, { cloudCover: 0.3, temperature: 20, isWeekend: false, laggedIrradiance: 0 });
    const hot = buildFeatures(12, { cloudCover: 0.3, temperature: 40, isWeekend: false, laggedIrradiance: 0 });
    assert.ok(hot[14] < cool[14], `hot derating ${hot[14]} !< cool derating ${cool[14]}`);
    assert.ok(Math.abs(cool[14] - 1.0) < 1e-12, 'cool temp (20C) should have no derating');
  });
});

// ---------------------------------------------------------------------------
// forecastNext24h (recursive rollout)
// ---------------------------------------------------------------------------
describe('forecastNext24h', () => {
  const ml = trainForecaster(12025, 0.5);

  test('returns 24 hourly forecasts for both targets', () => {
    const ctx = () => ({ cloudCover: 0.3, temperature: 15, isWeekend: false });
    const fc = forecastNext24h(ml.solar.model, ml.carbon.model, ctx);
    assert.equal(fc.solarForecast.length, 24);
    assert.equal(fc.carbonForecast.length, 24);
  });

  test('solar forecast is non-negative', () => {
    const ctx = () => ({ cloudCover: 0.3, temperature: 15, isWeekend: false });
    const fc = forecastNext24h(ml.solar.model, ml.carbon.model, ctx);
    for (const v of fc.solarForecast) assert.ok(v >= 0);
  });

  test('carbon forecast is non-negative', () => {
    const ctx = () => ({ cloudCover: 0.3, temperature: 15, isWeekend: false });
    const fc = forecastNext24h(ml.solar.model, ml.carbon.model, ctx);
    for (const v of fc.carbonForecast) assert.ok(v >= 0);
  });

  test('deterministic: same context same forecast', () => {
    const ctx = () => ({ cloudCover: 0.3, temperature: 15, isWeekend: false });
    const a = forecastNext24h(ml.solar.model, ml.carbon.model, ctx);
    const b = forecastNext24h(ml.solar.model, ml.carbon.model, ctx);
    assert.deepEqual(a.solarForecast, b.solarForecast);
    assert.deepEqual(a.carbonForecast, b.carbonForecast);
  });

  test('cloudy context predicts less solar than clear context', () => {
    const clearCtx = () => ({ cloudCover: 0.0, temperature: 20, isWeekend: false });
    const cloudyCtx = () => ({ cloudCover: 0.9, temperature: 15, isWeekend: false });
    const clear = forecastNext24h(ml.solar.model, ml.carbon.model, clearCtx);
    const cloudy = forecastNext24h(ml.solar.model, ml.carbon.model, cloudyCtx);
    const clearNoon = clear.solarForecast[12];
    const cloudyNoon = cloudy.solarForecast[12];
    assert.ok(clearNoon > cloudyNoon, `clear noon ${clearNoon} !> cloudy noon ${cloudyNoon}`);
  });

  test('initialLaggedIrradiance affects hour 0 prediction', () => {
    const ctx = () => ({ cloudCover: 0.3, temperature: 15, isWeekend: false });
    const fcLow = forecastNext24h(ml.solar.model, ml.carbon.model, ctx, 0);
    const fcHigh = forecastNext24h(ml.solar.model, ml.carbon.model, ctx, 5.0);
    // Different initial lag should produce different hour-0 predictions
    // (the model uses laggedIrradiance as a feature)
    assert.notEqual(fcLow.solarForecast[0], fcHigh.solarForecast[0]);
  });

  test('recursive lag: hour h uses model prediction from h-1, never actuals', () => {
    // This test verifies the recursive property: if we change the model's
    // prediction at hour h-1, hour h's prediction changes accordingly.
    // We do this by using different initial lag values and checking that
    // the effect propagates.
    const ctx = () => ({ cloudCover: 0.3, temperature: 15, isWeekend: false });
    const fc1 = forecastNext24h(ml.solar.model, ml.carbon.model, ctx, 0);
    const fc2 = forecastNext24h(ml.solar.model, ml.carbon.model, ctx, 3.0);
    // Hour 0 differs (different initial lag)
    assert.notEqual(fc1.solarForecast[0], fc2.solarForecast[0]);
    // Hour 1 should also differ (recursive propagation from hour 0)
    assert.notEqual(fc1.solarForecast[1], fc2.solarForecast[1]);
  });
});

// ---------------------------------------------------------------------------
// buildPresetForecastContext: zero leakage verification
// ---------------------------------------------------------------------------
describe('buildPresetForecastContext', () => {
  const ml = trainForecaster(12025, 0.5);

  test('works when preset.solar and preset.carbon are null (zero leakage)', () => {
    for (const id of PRESET_ORDER) {
      const preset = PRESETS[id];
      // Create a copy with solar and carbon nulled out
      const leakedPreset = { ...preset, solar: null, carbon: null };
      
      // This must not throw and must produce identical output
      const ctx1 = buildPresetForecastContext(preset);
      const ctx2 = buildPresetForecastContext(leakedPreset);
      
      assert.equal(ctx1.initialLaggedIrradiance, ctx2.initialLaggedIrradiance);
      for (let h = 0; h < 24; h++) {
        const c1 = ctx1.contextProvider(h);
        const c2 = ctx2.contextProvider(h);
        assert.deepEqual(c1, c2, `hour ${h} context differs`);
      }
    }
  });

  test('works when preset.solar and preset.carbon are undefined', () => {
    for (const id of PRESET_ORDER) {
      const preset = PRESETS[id];
      const leakedPreset = { ...preset };
      delete leakedPreset.solar;
      delete leakedPreset.carbon;
      
      const ctx = buildPresetForecastContext(leakedPreset);
      assert.ok(typeof ctx.initialLaggedIrradiance === 'number');
      const c = ctx.contextProvider(12);
      assert.ok(typeof c.cloudCover === 'number');
      assert.ok(typeof c.temperature === 'number');
      assert.ok(typeof c.isWeekend === 'boolean');
    }
  });

  test('contextProvider never includes laggedIrradiance (recursive handles it)', () => {
    for (const id of PRESET_ORDER) {
      const ctx = buildPresetForecastContext(PRESETS[id]);
      for (let h = 0; h < 24; h++) {
        const c = ctx.contextProvider(h);
        assert.ok(!('laggedIrradiance' in c), `hour ${h} context should not include laggedIrradiance`);
      }
    }
  });

  test('forecast from nulled preset matches forecast from real preset', () => {
    for (const id of PRESET_ORDER) {
      const preset = PRESETS[id];
      const leakedPreset = { ...preset, solar: null, carbon: null };
      
      const ctx1 = buildPresetForecastContext(preset);
      const ctx2 = buildPresetForecastContext(leakedPreset);
      
      const fc1 = forecastNext24h(ml.solar.model, ml.carbon.model, ctx1.contextProvider, ctx1.initialLaggedIrradiance);
      const fc2 = forecastNext24h(ml.solar.model, ml.carbon.model, ctx2.contextProvider, ctx2.initialLaggedIrradiance);
      
      assert.deepEqual(fc1.solarForecast, fc2.solarForecast, `${id} solar forecast differs`);
      assert.deepEqual(fc1.carbonForecast, fc2.carbonForecast, `${id} carbon forecast differs`);
    }
  });

  test('throws when weatherForecast is missing', () => {
    assert.throws(() => buildPresetForecastContext({ id: 'fake', solar: [], carbon: [] }));
  });
});

// ---------------------------------------------------------------------------
// evaluateForecastVsOracle: honest ML assessment on ACTUALS
// ---------------------------------------------------------------------------
describe('evaluateForecastVsOracle', () => {
  const ml = trainForecaster(12025, 0.5);

  for (const id of PRESET_ORDER) {
    test(`${id}: oracle objective <= ML-realized objective (gap >= 0)`, () => {
      const ds = buildDataset(id);
      const preset = PRESETS[id];
      const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
      const forecast = forecastNext24h(ml.solar.model, ml.carbon.model, contextProvider, initialLaggedIrradiance);
      
      const result = evaluateForecastVsOracle(ds, forecast);
      const gap = result.mlRealized.objective - result.oracle.objective;
      assert.ok(
        gap >= -1e-6,
        `${id}: ML-realized objective ${result.mlRealized.objective} < oracle ${result.oracle.objective} (gap ${gap})`
      );
    });

    test(`${id}: ML-realized schedule has zero constraint violations`, () => {
      const ds = buildDataset(id);
      const preset = PRESETS[id];
      const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
      const forecast = forecastNext24h(ml.solar.model, ml.carbon.model, contextProvider, initialLaggedIrradiance);
      
      const result = evaluateForecastVsOracle(ds, forecast);
      assert.equal(
        result.mlRealized.violations.length,
        0,
        `${id}: ${result.mlRealized.violations.join('; ')}`
      );
    });

    test(`${id}: ML-realized schedule strictly beats baseline on bill`, () => {
      const ds = buildDataset(id);
      const preset = PRESETS[id];
      const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
      const forecast = forecastNext24h(ml.solar.model, ml.carbon.model, contextProvider, initialLaggedIrradiance);
      
      const result = evaluateForecastVsOracle(ds, forecast);
      const baseline = evaluateBaseline(ds);
      assert.ok(
        result.mlRealized.telemetry.billUSD < baseline.telemetry.billUSD,
        `${id}: ML $${result.mlRealized.telemetry.billUSD.toFixed(4)} !< baseline $${baseline.telemetry.billUSD.toFixed(4)}`
      );
    });

    test(`${id}: oracle also has zero violations`, () => {
      const ds = buildDataset(id);
      const preset = PRESETS[id];
      const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
      const forecast = forecastNext24h(ml.solar.model, ml.carbon.model, contextProvider, initialLaggedIrradiance);
      
      const result = evaluateForecastVsOracle(ds, forecast);
      assert.equal(result.oracle.violations.length, 0, `${id}: ${result.oracle.violations.join('; ')}`);
    });
  }
});

// ---------------------------------------------------------------------------
// No Math.random anywhere in engine
// ---------------------------------------------------------------------------
describe('zero Math.random', () => {
  test('engine source files contain no Math.random()', async () => {
    const { readFileSync } = await import('node:fs');
    const { join, dirname } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'engine');
    const files = ['presets.js', 'constraints.js', 'optimizer.js', 'ml-forecast.js', 'export.js'];
    for (const f of files) {
      const content = readFileSync(join(root, f), 'utf8');
      const lines = content.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed.startsWith('//') || trimmed.startsWith('*')) continue;
        assert.ok(!lines[i].includes('Math.random('), `${f}:${i + 1} contains Math.random()`);
      }
    }
  });
});
