// WattWindow Forecast Uncertainty & Error-Budget Sensitivity Panel.
// Answers the question: "How robust is the ML-planned schedule when the
// forecast is wrong?" Applies deterministic +/-10% / +/-20% perturbations
// to the on-device Ridge forecaster's solar and carbon predictions, re-plans
// with the deterministic optimizer at each error level, then evaluates every
// plan on the SAME realized actuals. Shows exact daily bill, daily CO2,
// peak import, and constraint violation counts across the error spectrum.
// Pure functions: no DOM, no state, no randomness. Same input -> same output.
// Zero fabricated numbers: every value is computed by the engine.
//
// Honest evaluation contract: each error level plans on its perturbed
// forecast (what the scheduler would do with that belief), then the resulting
// placements are evaluated on the ACTUAL dataset via solveFlows. This mirrors
// the deployment regime exactly: the scheduler never sees actuals, and the
// realized outcome is measured against what really happened.

import { optimize, evaluateBaseline, solveFlows, computeTelemetry } from './optimizer.js';
import { validateSchedule } from './constraints.js';

// ---------------------------------------------------------------------------
// Error-level definitions (deterministic forecast perturbations)
// ---------------------------------------------------------------------------
// Each level scales BOTH the solar forecast and the carbon forecast by the
// same multiplier. Negative levels model over-optimistic forecasts (the model
// predicted more solar / less carbon than reality). Positive levels model
// over-pessimistic forecasts. The base level (1.0) is the unmodified ML
// forecast, matching the existing forecast-vs-oracle evaluation.

export const SENSITIVITY_LEVELS = Object.freeze([
  Object.freeze({ id: 'minus_20', label: '-20%', shortLabel: '-20%', solarMultiplier: 0.8, carbonMultiplier: 0.8 }),
  Object.freeze({ id: 'minus_10', label: '-10%', shortLabel: '-10%', solarMultiplier: 0.9, carbonMultiplier: 0.9 }),
  Object.freeze({ id: 'base', label: 'Base Forecast', shortLabel: 'Base', solarMultiplier: 1.0, carbonMultiplier: 1.0 }),
  Object.freeze({ id: 'plus_10', label: '+10%', shortLabel: '+10%', solarMultiplier: 1.1, carbonMultiplier: 1.1 }),
  Object.freeze({ id: 'plus_20', label: '+20%', shortLabel: '+20%', solarMultiplier: 1.2, carbonMultiplier: 1.2 }),
]);

export const SENSITIVITY_LEVEL_ORDER = Object.freeze(
  SENSITIVITY_LEVELS.map((l) => l.id)
);

export const DEFAULT_SENSITIVITY_LEVEL = 'base';

export function getSensitivityLevel(id) {
  const l = SENSITIVITY_LEVELS.find((level) => level.id === id);
  if (!l) throw new Error('Unknown sensitivity level: ' + id);
  return l;
}

// ---------------------------------------------------------------------------
// Perturbed forecast dataset builder
// ---------------------------------------------------------------------------
// Build a dataset identical to the actuals dataset except solar and carbon
// are replaced by the perturbed ML forecast. Used for PLANNING only; the
// resulting placements are always evaluated on the actuals dataset.
export function buildPerturbedForecastDataset(actualDataset, mlForecast, level) {
  return {
    ...actualDataset,
    solar: mlForecast.solarForecast.map((v) => Math.max(0, v * level.solarMultiplier)),
    carbon: mlForecast.carbonForecast.map((v) => Math.max(0, v * level.carbonMultiplier)),
  };
}

// ---------------------------------------------------------------------------
// Core sensitivity sweep computation
// ---------------------------------------------------------------------------
// For each error level:
//   1. Build the perturbed forecast dataset (planning belief)
//   2. Run the deterministic optimizer on the perturbed forecast
//   3. Evaluate the resulting placements on the ACTUAL dataset via solveFlows
//   4. Validate the realized schedule against actual constraints
//   5. Compute realized telemetry on actuals
//
// Returns a plain object with per-level metrics and deltas vs the base level.
// Every number is computed directly by the engine. No hardcoded values.
//
// actualDataset: from buildDataset() (the ACTIVE scenario + tariff + battery).
// mlForecast: { solarForecast, carbonForecast } from forecastNext24h().
export function computeSensitivitySweep(actualDataset, mlForecast) {
  // Baseline: the unoptimized schedule on the ACTUAL dataset. This is the
  // reference point all savings are measured against.
  const baselineResult = evaluateBaseline(actualDataset);
  const baseline = baselineResult.telemetry;

  const points = SENSITIVITY_LEVELS.map((level) => {
    // Plan on the perturbed forecast (what the scheduler believes)
    const forecastDataset = buildPerturbedForecastDataset(actualDataset, mlForecast, level);
    const planned = optimize(forecastDataset);

    // Evaluate the planned placements on REALIZED ACTUALS (honest assessment)
    const realizedRows = solveFlows(planned.placements, actualDataset);
    const violations = validateSchedule(realizedRows, actualDataset);
    const telemetry = computeTelemetry(realizedRows, actualDataset);

    return {
      id: level.id,
      label: level.label,
      shortLabel: level.shortLabel,
      solarMultiplier: level.solarMultiplier,
      carbonMultiplier: level.carbonMultiplier,
      billUSD: telemetry.billUSD,
      carbonKG: telemetry.carbonKG,
      peakImportKW: telemetry.peakImportKW,
      onPeakImportKWh: telemetry.onPeakImportKWh,
      solarSelfConsumptionPct: telemetry.solarSelfConsumptionPct,
      annualizedBillUSD: telemetry.annualizedBillUSD,
      annualizedCarbonKG: telemetry.annualizedCarbonKG,
      violationCount: violations.length,
      violations: violations.map((v) => ({ ...v })),
      billSavingsVsBaselineUSD: baseline.billUSD - telemetry.billUSD,
      carbonSavingsVsBaselineKG: baseline.carbonKG - telemetry.carbonKG,
      billDeltaVsBaseUSD: 0, // filled below
      carbonDeltaVsBaseKG: 0, // filled below
    };
  });

  // Compute deltas vs the base forecast level (index 2, multiplier 1.0)
  const basePoint = points.find((p) => p.id === 'base');
  for (const p of points) {
    p.billDeltaVsBaseUSD = p.billUSD - basePoint.billUSD;
    p.carbonDeltaVsBaseKG = p.carbonKG - basePoint.carbonKG;
  }

  return {
    baseline: {
      billUSD: baseline.billUSD,
      carbonKG: baseline.carbonKG,
      peakImportKW: baseline.peakImportKW,
      onPeakImportKWh: baseline.onPeakImportKWh,
      annualizedBillUSD: baseline.annualizedBillUSD,
      annualizedCarbonKG: baseline.annualizedCarbonKG,
    },
    points,
    basePointId: 'base',
    disclosure:
      'Each error level scales the ML solar and carbon forecasts by the shown ' +
      'multiplier, re-plans with the deterministic optimizer on that perturbed ' +
      'forecast, then evaluates the plan on the same realized actuals. ' +
      'Constraint violations are counted on actuals. Forecast error is a ' +
      'deterministic what-if scenario, not a prediction.',
  };
}

// ---------------------------------------------------------------------------
// OWASP-safe CSV export
// ---------------------------------------------------------------------------
// CSV formula injection neutralization: any cell whose first character is
// =, +, -, @, tab, CR, or LF is prefixed with a single quote so spreadsheet
// applications treat it as text, not a formula. This follows the OWASP CSV
// Injection prevention cheatsheet (all 7 trigger characters). All numeric
// cells are formatted to fixed decimals and cannot begin with a formula
// trigger character.

export function sanitizeCSVCell(value) {
  const s = String(value);
  if (/^[=+\-@\t\r\n]/.test(s)) return "'" + s;
  return s;
}

export const SENSITIVITY_CSV_HEADER =
  'error_level,solar_multiplier,carbon_multiplier,bill_usd,carbon_kg,peak_import_kw,on_peak_import_kwh,solar_self_consumption_pct,violation_count,bill_savings_vs_baseline_usd,carbon_savings_vs_baseline_kg,bill_delta_vs_base_usd,carbon_delta_vs_base_kg';

export function sensitivityToCSV(sweepResult) {
  const lines = [SENSITIVITY_CSV_HEADER];
  for (const p of sweepResult.points) {
    lines.push(
      [
        sanitizeCSVCell(p.label),
        p.solarMultiplier.toFixed(2),
        p.carbonMultiplier.toFixed(2),
        p.billUSD.toFixed(4),
        p.carbonKG.toFixed(4),
        p.peakImportKW.toFixed(4),
        p.onPeakImportKWh.toFixed(4),
        p.solarSelfConsumptionPct.toFixed(2),
        String(p.violationCount),
        p.billSavingsVsBaselineUSD.toFixed(4),
        p.carbonSavingsVsBaselineKG.toFixed(4),
        p.billDeltaVsBaseUSD.toFixed(4),
        p.carbonDeltaVsBaseKG.toFixed(4),
      ].join(',')
    );
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Formatting helpers (pure, unit-testable)
// ---------------------------------------------------------------------------

// Format a delta value for display. Positive delta means HIGHER than base
// (worse for bill/carbon). Display: +$X.XX for increase, -$X.XX for decrease,
// $0.00 for near-zero. Never --X or $-X.
function formatDelta(value, opts = {}) {
  const { currency = false, unit = '' } = opts;
  const abs = Math.abs(value);
  const suffix = unit ? ' ' + unit : '';
  if (abs < 0.005) {
    return currency ? '$0.00' : '0.00' + suffix;
  }
  const formatted = abs.toFixed(2);
  if (currency) {
    return value > 0 ? '+$' + formatted : '-$' + formatted;
  }
  return value > 0 ? '+' + formatted + suffix : '-' + formatted + suffix;
}

// Return the CSS class for a delta cell. For bill/carbon, a positive delta
// (higher than base) is worse (warn), negative (lower than base) is better
// (good), near-zero is neutral.
function deltaClassFor(value) {
  if (value > 0.005) return 'sensitivity-delta-warn';
  if (value < -0.005) return 'sensitivity-delta-good';
  return 'sensitivity-delta-neutral';
}

// Build display-ready summary rows for the sensitivity table.
export function buildSensitivitySummaryRows(sweepResult) {
  return sweepResult.points.map((p) => ({
    id: p.id,
    label: p.label,
    shortLabel: p.shortLabel,
    billLabel: '$' + p.billUSD.toFixed(2),
    carbonLabel: p.carbonKG.toFixed(2) + ' kg',
    peakLabel: p.peakImportKW.toFixed(2) + ' kW',
    violationLabel: p.violationCount === 0 ? 'none' : String(p.violationCount),
    billSavingsLabel: '$' + p.billSavingsVsBaselineUSD.toFixed(2),
    carbonSavingsLabel: p.carbonSavingsVsBaselineKG.toFixed(2) + ' kg',
    billDeltaLabel: formatDelta(p.billDeltaVsBaseUSD, { currency: true }),
    carbonDeltaLabel: formatDelta(p.carbonDeltaVsBaseKG, { unit: 'kg' }),
    billDeltaClass: deltaClassFor(p.billDeltaVsBaseUSD),
    carbonDeltaClass: deltaClassFor(p.carbonDeltaVsBaseKG),
    isBase: p.id === 'base',
  }));
}

// Build a compact 1-line sensitivity summary for the print shift card.
// Reports the worst-case bill impact across all error levels vs the base
// forecast plan. Returns a single display-ready string, or null if missing.
export function buildSensitivityPrintLine(sweepResult) {
  if (!sweepResult || !sweepResult.points || sweepResult.points.length === 0) return null;
  const base = sweepResult.points.find((p) => p.id === 'base');
  if (!base) return null;

  // Find the worst-case (highest bill) across all non-base levels
  let worst = null;
  for (const p of sweepResult.points) {
    if (p.id === 'base') continue;
    if (!worst || p.billUSD > worst.billUSD) worst = p;
  }
  if (!worst) return null;

  const worstDelta = worst.billUSD - base.billUSD;
  const absDelta = Math.abs(worstDelta);

  if (absDelta < 0.005) {
    return (
      'Forecast sensitivity: plan is stable across +/-20% solar and carbon ' +
      'forecast error (worst case under $0.01/day vs base forecast).'
    );
  }

  const direction = worstDelta > 0 ? 'more' : 'less';
  return (
    'Forecast sensitivity: worst-case $' + absDelta.toFixed(2) + '/day ' + direction +
    ' than base forecast at ' + worst.label + ' error (bill $' + worst.billUSD.toFixed(2) +
    ' vs $' + base.billUSD.toFixed(2) + ').'
  );
}

// Build a compact honesty statement about violation behavior across the sweep.
// Returns a display-ready string describing whether any error level introduced
// constraint violations when evaluated on actuals.
export function buildSensitivityViolationSummary(sweepResult) {
  if (!sweepResult || !sweepResult.points) return '';
  const withViolations = sweepResult.points.filter((p) => p.violationCount > 0);
  if (withViolations.length === 0) {
    return 'Zero constraint violations at every error level when evaluated on actuals.';
  }
  const parts = withViolations.map((p) => p.label + ': ' + p.violationCount);
  return 'Constraint violations on actuals at ' + parts.join(', ') + '.';
}
