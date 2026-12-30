// WattWindow v12 regression tests: adversarial audit P1/P2 fixes.
// Covers: WW-1 zero battery capacity NaN guard, WW-2/WW-3 unified OWASP CSV
// sanitization (ASCII + full-width triggers, strict numeric passthrough),
// WW-4/WW-5 unschedulable appliance detection in validateSchedule, and the
// SW v19 cache contract with csv.js precached.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildDataset, PRESET_ORDER } from '../src/engine/presets.js';
import { optimize, evaluateBaseline, solveFlows } from '../src/engine/optimizer.js';
import { validateSchedule } from '../src/engine/constraints.js';
import { scheduleToCSV, summaryToCSV } from '../src/engine/export.js';
import { sanitizeCSVCell } from '../src/engine/csv.js';
import { computeSensitivitySweep, sensitivityToCSV } from '../src/engine/sensitivity.js';
import { trainForecaster, forecastNext24h, buildPresetForecastContext } from '../src/engine/ml-forecast.js';
import { PRESETS } from '../src/engine/presets.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SW_SRC = readFileSync(join(ROOT, 'sw.js'), 'utf8');
const SW_CODE = SW_SRC.replace(/\/\/[^\n]*/g, '');

// ---------------------------------------------------------------------------
// WW-1 (P1): Zero battery capacity produces no NaN in schedule state or CSV
// ---------------------------------------------------------------------------
describe('WW-1: zero battery capacity NaN guard', () => {
  test('optimize with 0 kWh battery produces 0 (not NaN) batterySocPct in every row', () => {
    const ds = buildDataset('winter_weekday', {});
    ds.battery = { ...ds.battery, capacityKWh: 0, initialSocPct: 0 };
    const result = optimize(ds);
    for (const row of result.rows) {
      assert.equal(row.batterySocPct, 0, `hour ${row.hour}: batterySocPct is 0, not NaN`);
      assert.ok(Number.isFinite(row.batterySocPct), `hour ${row.hour}: batterySocPct is finite`);
    }
  });

  test('optimize with 0 kWh battery and nonzero initialSocPct still produces 0', () => {
    const ds = buildDataset('winter_weekday', {});
    ds.battery = { ...ds.battery, capacityKWh: 0, initialSocPct: 50 };
    const result = optimize(ds);
    for (const row of result.rows) {
      assert.equal(row.batterySocPct, 0, `hour ${row.hour}: batterySocPct is 0`);
      assert.ok(Number.isFinite(row.batterySocPct), `hour ${row.hour}: finite`);
    }
  });

  test('scheduleToCSV with 0 kWh battery contains no NaN or Infinity strings', () => {
    const ds = buildDataset('winter_weekday', {});
    ds.battery = { ...ds.battery, capacityKWh: 0, initialSocPct: 0 };
    const result = optimize(ds);
    const csv = scheduleToCSV(result.rows);
    assert.ok(!csv.includes('NaN'), 'CSV has no NaN');
    assert.ok(!csv.includes('Infinity'), 'CSV has no Infinity');
    assert.ok(!csv.includes('-Infinity'), 'CSV has no -Infinity');
  });

  test('validateSchedule with 0 kWh battery produces no SoC trajectory violations', () => {
    const ds = buildDataset('winter_weekday', {});
    ds.battery = { ...ds.battery, capacityKWh: 0, initialSocPct: 0 };
    const result = optimize(ds);
    const violations = validateSchedule(result.rows, ds);
    const socViolations = violations.filter((v) => v.includes('SoC') || v.includes('trajectory'));
    assert.equal(socViolations.length, 0, `no SoC violations: ${socViolations.join('; ')}`);
  });

  test('evaluateBaseline with 0 kWh battery produces 0 batterySocPct', () => {
    const ds = buildDataset('winter_weekday', {});
    ds.battery = { ...ds.battery, capacityKWh: 0, initialSocPct: 0 };
    const result = evaluateBaseline(ds);
    for (const row of result.rows) {
      assert.equal(row.batterySocPct, 0, `hour ${row.hour}: baseline batterySocPct is 0`);
    }
  });

  test('all presets with 0 kWh battery produce finite batterySocPct', () => {
    for (const presetId of PRESET_ORDER) {
      const ds = buildDataset(presetId, {});
      ds.battery = { ...ds.battery, capacityKWh: 0, initialSocPct: 0 };
      const result = optimize(ds);
      for (const row of result.rows) {
        assert.ok(Number.isFinite(row.batterySocPct), `${presetId} hour ${row.hour}: finite`);
        assert.equal(row.batterySocPct, 0, `${presetId} hour ${row.hour}: is 0`);
      }
    }
  });
});

// ---------------------------------------------------------------------------
// WW-2/WW-3 (P1/P2): Unified OWASP CSV sanitization across all exporters
// ---------------------------------------------------------------------------
describe('WW-2/WW-3: unified CSV sanitization', () => {
  // --- ASCII triggers ---
  test('sanitizeCSVCell neutralizes all 7 ASCII OWASP trigger characters', () => {
    for (const trigger of ['=', '+', '-', '@', '\t', '\r', '\n']) {
      const result = sanitizeCSVCell(trigger + 'SUM(A1:A10)');
      assert.ok(result.startsWith("'"), `trigger ${JSON.stringify(trigger)} is neutralized`);
    }
  });

  // --- Full-width triggers (WW-3) ---
  test('sanitizeCSVCell neutralizes full-width equals U+FF1D', () => {
    const result = sanitizeCSVCell('＝SUM(A1:A10)');
    assert.ok(result.startsWith("'"), 'full-width equals is neutralized');
    assert.equal(result, "'＝SUM(A1:A10)");
  });

  test('sanitizeCSVCell neutralizes full-width plus U+FF0B', () => {
    const result = sanitizeCSVCell('＋SUM(A1:A10)');
    assert.ok(result.startsWith("'"), 'full-width plus is neutralized');
  });

  test('sanitizeCSVCell neutralizes full-width minus U+FF0D', () => {
    const result = sanitizeCSVCell('－SUM(A1:A10)');
    assert.ok(result.startsWith("'"), 'full-width minus is neutralized');
  });

  test('sanitizeCSVCell neutralizes full-width at U+FF20', () => {
    const result = sanitizeCSVCell('＠SUM(A1:A10)');
    assert.ok(result.startsWith("'"), 'full-width at is neutralized');
  });

  // --- Leading whitespace before triggers ---
  test('sanitizeCSVCell neutralizes triggers preceded by leading spaces', () => {
    assert.equal(sanitizeCSVCell('  =cmd'), "'  =cmd");
    assert.equal(sanitizeCSVCell('  +cmd'), "'  +cmd");
    assert.equal(sanitizeCSVCell('  -cmd'), "'  -cmd");
    assert.equal(sanitizeCSVCell('  @cmd'), "'  @cmd");
  });

  test('sanitizeCSVCell neutralizes full-width triggers preceded by leading spaces', () => {
    assert.equal(sanitizeCSVCell('  ＝cmd'), "'  ＝cmd");
    assert.equal(sanitizeCSVCell('  ＋cmd'), "'  ＋cmd");
    assert.equal(sanitizeCSVCell('  －cmd'), "'  －cmd");
    assert.equal(sanitizeCSVCell('  ＠cmd'), "'  ＠cmd");
  });

  // --- Strict numeric passthrough ---
  test('sanitizeCSVCell passes strict finite negative numbers through unchanged', () => {
    assert.equal(sanitizeCSVCell('-8.2682'), '-8.2682');
    assert.equal(sanitizeCSVCell('-66.38'), '-66.38');
    assert.equal(sanitizeCSVCell('-100.00'), '-100.00');
    assert.equal(sanitizeCSVCell('-0.0001'), '-0.0001');
  });

  test('sanitizeCSVCell passes strict finite positive numbers through unchanged', () => {
    assert.equal(sanitizeCSVCell('0'), '0');
    assert.equal(sanitizeCSVCell('0.00'), '0.00');
    assert.equal(sanitizeCSVCell('123.45'), '123.45');
    assert.equal(sanitizeCSVCell('+4.5'), '+4.5');
    assert.equal(sanitizeCSVCell('1e3'), '1e3');
    assert.equal(sanitizeCSVCell('1.5e-3'), '1.5e-3');
    assert.equal(sanitizeCSVCell('.5'), '.5');
  });

  test('sanitizeCSVCell does NOT pass through non-numeric strings starting with -', () => {
    // -SUM(A1:A10) is not a valid number, so it must be neutralized
    const result = sanitizeCSVCell('-SUM(A1:A10)');
    assert.ok(result.startsWith("'"), 'non-numeric dash-prefixed string is neutralized');
  });

  test('sanitizeCSVCell does NOT pass through numbers with leading whitespace', () => {
    // " -8.2682" has leading whitespace, so it is not a "strict plain" number
    const result = sanitizeCSVCell(' -8.2682');
    assert.ok(result.startsWith("'"), 'whitespace-padded number is neutralized');
  });

  test('sanitizeCSVCell leaves safe strings unchanged', () => {
    assert.equal(sanitizeCSVCell('hello'), 'hello');
    assert.equal(sanitizeCSVCell('base'), 'base');
    assert.equal(sanitizeCSVCell('Base Forecast'), 'Base Forecast');
    assert.equal(sanitizeCSVCell(''), '');
    assert.equal(sanitizeCSVCell('  spaced'), '  spaced');
    assert.equal(sanitizeCSVCell('bill_usd'), 'bill_usd');
  });

  // --- summaryToCSV applies sanitization (WW-2) ---
  test('summaryToCSV applies sanitizeCSVCell to metric name column', () => {
    const ds = buildDataset('winter_weekday', {});
    const baseline = evaluateBaseline(ds);
    const optimized = optimize(ds);
    const csv = summaryToCSV(baseline.telemetry, optimized.telemetry);
    const lines = csv.trim().split('\n');
    // Header + 6 data rows
    assert.equal(lines.length, 7, 'header + 6 data rows');
    // Every data row's first cell (metric name) must not start with a trigger
    for (let i = 1; i < lines.length; i++) {
      const firstCell = lines[i].split(',')[0];
      assert.ok(!/^[=+\-@\t\r\n]/.test(firstCell), `metric name "${firstCell}" has no trigger prefix`);
    }
  });

  test('summaryToCSV negative delta values pass through as strict numbers', () => {
    const ds = buildDataset('winter_weekday', {});
    const baseline = evaluateBaseline(ds);
    const optimized = optimize(ds);
    const csv = summaryToCSV(baseline.telemetry, optimized.telemetry);
    // Negative deltas like -8.2682 are strict numeric literals and must NOT
    // be quote-prefixed (they are valid numbers, not injection vectors).
    assert.ok(!csv.includes("'-"), 'no quote-prefixed negative numbers in summary CSV');
  });

  // --- scheduleToCSV applies sanitization ---
  test('scheduleToCSV applies sanitizeCSVCell to all cells', () => {
    const ds = buildDataset('winter_weekday', {});
    const result = optimize(ds);
    const csv = scheduleToCSV(result.rows);
    const lines = csv.trim().split('\n');
    assert.equal(lines.length, 25, 'header + 24 data rows');
    // No cell should have a quote prefix (all values are strict numbers)
    assert.ok(!csv.includes("'"), 'no quote prefixes in schedule CSV (all numeric)');
  });

  // --- sensitivityToCSV uses the shared sanitizer ---
  test('sensitivityToCSV label column uses shared sanitizeCSVCell', () => {
    const mlModels = trainForecaster(12025, 0.5);
    const preset = PRESETS['winter_weekday'];
    const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
    const fc = forecastNext24h(mlModels.solar.model, mlModels.carbon.model, contextProvider, initialLaggedIrradiance);
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const sweep = computeSensitivitySweep(ds, fc);
    const csv = sensitivityToCSV(sweep);
    const lines = csv.trim().split('\n').slice(1);
    // Labels like "-20%" and "-10%" start with "-" but are NOT strict numbers,
    // so they must be quote-prefixed.
    const firstCells = lines.map((l) => l.split(',')[0]);
    assert.ok(
      firstCells.some((c) => c.startsWith("'")),
      'at least one sensitivity label is quote-prefixed'
    );
  });

  test('sanitizeCSVCell is identical across export.js and sensitivity.js imports', async () => {
    const csvModule = await import('../src/engine/csv.js');
    const sensitivityModule = await import('../src/engine/sensitivity.js');
    assert.equal(
      csvModule.sanitizeCSVCell,
      sensitivityModule.sanitizeCSVCell,
      'same function reference shared across modules'
    );
  });
});

// ---------------------------------------------------------------------------
// WW-4/WW-5 (P2): Unschedulable appliance detection in validateSchedule
// ---------------------------------------------------------------------------
describe('WW-4/WW-5: unschedulable appliance detection in validateSchedule', () => {
  test('validateSchedule detects all-zero pool pump placement at lambda=2.5', () => {
    const ds = buildDataset('winter_weekday', { lambda: 2.5 });
    const result = optimize(ds);
    // Precondition: the optimizer leaves the pool pump unplaced
    const poolPumpUnplaced = result.placements['pool_pump'].every((v) => v <= 1e-6);
    assert.ok(poolPumpUnplaced, 'precondition: pool pump is unplaced at lambda=2.5');
    // validateSchedule must disclose it
    const violations = validateSchedule(result.rows, ds);
    assert.ok(violations.length > 0, 'validateSchedule returns violations');
    assert.ok(
      violations.some((v) => v.includes('Pool Pump') && v.includes('unscheduled')),
      `Pool Pump unscheduled disclosed: ${violations.join('; ')}`
    );
  });

  test('validateSchedule is silent when all block appliances are placed', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = optimize(ds);
    const violations = validateSchedule(result.rows, ds);
    const unscheduledViolations = violations.filter((v) => v.includes('unscheduled'));
    assert.equal(unscheduledViolations.length, 0, 'no unscheduled violations at lambda=0');
  });

  test('validateSchedule detects manually zeroed block appliance', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = optimize(ds);
    // Manually zero out the dishwasher column
    const corrupted = result.rows.map((r) => ({ ...r, dishwasherKW: 0 }));
    const violations = validateSchedule(corrupted, ds);
    assert.ok(
      violations.some((v) => v.includes('Dishwasher') && v.includes('unscheduled')),
      `Dishwasher unscheduled detected: ${violations.join('; ')}`
    );
  });

  test('optimize() result violations array includes unscheduled appliances', () => {
    const ds = buildDataset('winter_weekday', { lambda: 2.5 });
    const result = optimize(ds);
    assert.ok(
      result.violations.some((v) => v.includes('unscheduled')),
      `optimize() violations include unscheduled: ${result.violations.join('; ')}`
    );
  });

  test('extreme lambda disclosure is consistent: optimize violations match validateSchedule', () => {
    const ds = buildDataset('winter_weekday', { lambda: 2.5 });
    const result = optimize(ds);
    const directViolations = validateSchedule(result.rows, ds);
    // The optimize() result violations should match a direct validateSchedule call
    assert.deepEqual(result.violations, directViolations, 'optimize violations match direct validateSchedule');
  });

  test('all presets at lambda=0 have no unscheduled appliance violations', () => {
    for (const presetId of PRESET_ORDER) {
      const ds = buildDataset(presetId, { lambda: 0 });
      const result = optimize(ds);
      const unscheduled = result.violations.filter((v) => v.includes('unscheduled'));
      assert.equal(unscheduled.length, 0, `${presetId}: no unscheduled at lambda=0`);
    }
  });
});

// ---------------------------------------------------------------------------
// SW v19 contract: csv.js precached, v16 fully removed
// ---------------------------------------------------------------------------
describe('SW v19 contract', () => {
  test('cache name is wattwindow-v19-static', () => {
    assert.ok(SW_CODE.includes("'v19-static'"), 'cache suffix is v19-static');
  });

  test('csv.js is in STATIC_ASSETS', () => {
    assert.ok(SW_SRC.includes("'./src/engine/csv.js'"), 'csv.js is pre-cached');
  });

  test('old v16 cache name is fully removed', () => {
    assert.ok(!SW_CODE.includes('v16-static'), 'v16-static not in SW code');
  });

  test('all engine modules are precached', () => {
    for (const mod of ['presets', 'constraints', 'optimizer', 'ml-forecast', 'export', 'csv', 'verdict', 'attribution', 'pareto', 'resilience', 'sensitivity', 'shocks']) {
      assert.ok(
        SW_SRC.includes(`'./src/engine/${mod}.js'`),
        `${mod}.js is pre-cached`
      );
    }
  });
});
