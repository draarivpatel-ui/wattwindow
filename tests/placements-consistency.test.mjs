// WattWindow test suite: optimize() placements/rows consistency (P1-1 regression)
// and sensitivity violations shape (P2 regression).
//
// P1-1: optimize() ran improvementPasses() which improved `rows` but returned
// the pre-improvement `placements` object. Three engine modules consumed the
// stale placements (evaluateForecastVsOracle, computeSensitivitySweep,
// computeResilienceComparison reserve solver), making the ML-vs-Oracle gap
// unfair (ML side denied improvement passes that the oracle side received).
// These tests assert that result.placements and result.rows are ALWAYS
// consistent: solveFlows(result.placements, dataset) must reproduce
// result.rows bill & CO2 to within 1e-9.
//
// P2: sensitivity.js had `violations: violations.map((v) => ({ ...v }))`
// which spread strings into character-indexed objects ({"0":"P","1":"o",...}).
// These tests assert violations entries remain clean strings.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { buildDataset, PRESET_ORDER } from '../src/engine/presets.js';
import { optimize, solveFlows, computeTelemetry, evaluateForecastVsOracle } from '../src/engine/optimizer.js';
import { computeSensitivitySweep } from '../src/engine/sensitivity.js';
import { trainForecaster, forecastNext24h, buildPresetForecastContext } from '../src/engine/ml-forecast.js';
import { PRESETS } from '../src/engine/presets.js';

// Lambda values spanning the full operating range (pareto grid + balanced candidates)
const LAMBDAS = [0, 0.25, 0.55, 0.6, 0.7, 2.5];

// ---------------------------------------------------------------------------
// P1-1: optimize().placements must be consistent with optimize().rows
// ---------------------------------------------------------------------------
describe('optimize() placements/rows consistency (P1-1)', () => {
  for (const presetId of PRESET_ORDER) {
    for (const lambda of LAMBDAS) {
      test(`${presetId} lambda=${lambda}: solveFlows(placements) reproduces rows bill & CO2 within 1e-9`, () => {
        const ds = buildDataset(presetId, { lambda });
        const result = optimize(ds);

        // Re-solve flows from the returned placements
        const resolvedRows = solveFlows(result.placements, ds);
        const resolvedTelemetry = computeTelemetry(resolvedRows, ds);

        // The returned rows' telemetry
        const rowsTelemetry = computeTelemetry(result.rows, ds);

        assert.ok(
          Math.abs(resolvedTelemetry.billUSD - rowsTelemetry.billUSD) < 1e-9,
          `${presetId}/${lambda}: bill mismatch: placements-derived $${resolvedTelemetry.billUSD} vs rows $${rowsTelemetry.billUSD}`
        );
        assert.ok(
          Math.abs(resolvedTelemetry.carbonKG - rowsTelemetry.carbonKG) < 1e-9,
          `${presetId}/${lambda}: CO2 mismatch: placements-derived ${resolvedTelemetry.carbonKG} vs rows ${rowsTelemetry.carbonKG}`
        );
      });
    }
  }
});

// ---------------------------------------------------------------------------
// P1-1: evaluateForecastVsOracle must use post-improvement ML placements
// ---------------------------------------------------------------------------
describe('evaluateForecastVsOracle uses post-improvement placements (P1-1)', () => {
  const ml = trainForecaster(12025, 0.5);

  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: mlPlanned.placements consistent with mlPlanned.rows`, () => {
      const ds = buildDataset(presetId);
      const preset = PRESETS[presetId];
      const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
      const forecast = forecastNext24h(ml.solar.model, ml.carbon.model, contextProvider, initialLaggedIrradiance);

      const result = evaluateForecastVsOracle(ds, forecast);

      // mlPlanned.placements must reproduce mlPlanned.rows when re-solved
      // on the SAME forecast dataset (the planning dataset)
      const resolvedRows = solveFlows(result.mlPlanned.placements, result.forecastDataset);
      const resolvedTelemetry = computeTelemetry(resolvedRows, result.forecastDataset);
      const rowsTelemetry = computeTelemetry(result.mlPlanned.rows, result.forecastDataset);

      assert.ok(
        Math.abs(resolvedTelemetry.billUSD - rowsTelemetry.billUSD) < 1e-9,
        `${presetId}: mlPlanned bill mismatch: placements-derived $${resolvedTelemetry.billUSD} vs rows $${rowsTelemetry.billUSD}`
      );
      assert.ok(
        Math.abs(resolvedTelemetry.carbonKG - rowsTelemetry.carbonKG) < 1e-9,
        `${presetId}: mlPlanned CO2 mismatch: placements-derived ${resolvedTelemetry.carbonKG} vs rows ${rowsTelemetry.carbonKG}`
      );
    });

    test(`${presetId}: mlRealized.placements consistent with mlRealized.rows on actuals`, () => {
      const ds = buildDataset(presetId);
      const preset = PRESETS[presetId];
      const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
      const forecast = forecastNext24h(ml.solar.model, ml.carbon.model, contextProvider, initialLaggedIrradiance);

      const result = evaluateForecastVsOracle(ds, forecast);

      // mlRealized.placements must reproduce mlRealized.rows on the ACTUAL dataset
      const resolvedRows = solveFlows(result.mlRealized.placements, ds);
      const resolvedTelemetry = computeTelemetry(resolvedRows, ds);
      const rowsTelemetry = computeTelemetry(result.mlRealized.rows, ds);

      assert.ok(
        Math.abs(resolvedTelemetry.billUSD - rowsTelemetry.billUSD) < 1e-9,
        `${presetId}: mlRealized bill mismatch: placements-derived $${resolvedTelemetry.billUSD} vs rows $${rowsTelemetry.billUSD}`
      );
      assert.ok(
        Math.abs(resolvedTelemetry.carbonKG - rowsTelemetry.carbonKG) < 1e-9,
        `${presetId}: mlRealized CO2 mismatch: placements-derived ${resolvedTelemetry.carbonKG} vs rows ${rowsTelemetry.carbonKG}`
      );
    });
  }
});

// ---------------------------------------------------------------------------
// P2: sensitivity violations entries must be strings, not char-spread objects
// ---------------------------------------------------------------------------
describe('sensitivity violations shape (P2)', () => {
  const ml = trainForecaster(12025, 0.5);

  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: every violations entry is a string (not char-spread object)`, () => {
      const ds = buildDataset(presetId);
      const preset = PRESETS[presetId];
      const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
      const forecast = forecastNext24h(ml.solar.model, ml.carbon.model, contextProvider, initialLaggedIrradiance);

      // Try both default and balanced lambda to maximize chance of violations
      for (const evalLambda of [undefined, 0.55, 0.7]) {
        const options = evalLambda !== undefined ? { evaluationLambda: evalLambda } : {};
        const sweep = computeSensitivitySweep(ds, forecast, options);

        for (const point of sweep.points) {
          for (let i = 0; i < point.violations.length; i++) {
            const v = point.violations[i];
            assert.equal(
              typeof v,
              'string',
              `${presetId}/${point.id}/lambda=${evalLambda}: violations[${i}] is ${typeof v}, expected string. Value: ${JSON.stringify(v)}`
            );
          }
        }
      }
    });
  }
});
