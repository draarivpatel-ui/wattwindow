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
// Balanced carbon-weight candidates for disclosed fallback evaluation
// ---------------------------------------------------------------------------
// At a bill-only carbon weight (lambda = 0) the optimizer's effective price
// is the tariff alone, so solar and carbon forecast perturbations cannot
// change any block placement or EV allocation decision: the sweep is flat.
// Forecast-error sensitivity only becomes visible at carbon weights where
// the perturbed carbon forecast actually reorders effective prices across
// candidate hours. These two balanced candidates were verified against the
// real engine on all 4 presets: 0.55 $/kg exposes forecast-error sensitivity
// on Winter Peak Weekday, Summer Heatwave Peak, and EV Road-Trip Night;
// 0.70 $/kg exposes it on Winter Peak Weekday, EV Road-Trip Night, and
// Cloudy Low-Solar Day. Together the two candidates cover all 4 presets.
// Every fallback is disclosed in the UI, the CSV export, and the JSON
// report with the exact evaluated weight. No value is ever fabricated.

export const SENSITIVITY_BALANCED_LAMBDA_CANDIDATES = Object.freeze([0.55, 0.7]);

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
// options.evaluationLambda: optional carbon weight the whole sweep is
//   evaluated at (planning AND realized flow solving). Defaults to the
//   dataset's own lambda, preserving the original contract. When it differs
//   from the dataset lambda, every internal dataset carries the evaluation
//   lambda and the result discloses both weights (evaluationLambda,
//   userLambda, evaluatedAtUserWeight, weightNote) so the UI, CSV export,
//   and JSON report always state the exact evaluated weight.
export function computeSensitivitySweep(actualDataset, mlForecast, options = {}) {
  const userLambda = actualDataset.lambda || 0;
  const evaluationLambda =
    options.evaluationLambda !== undefined ? options.evaluationLambda : userLambda;
  // The dataset every internal computation runs on. When the evaluation
  // weight equals the dataset weight this is the identical object, so the
  // default contract is byte-for-byte unchanged.
  const evalDataset =
    evaluationLambda === userLambda
      ? actualDataset
      : { ...actualDataset, lambda: evaluationLambda };

  // Baseline: the unoptimized schedule on the evaluation dataset. This is the
  // reference point all savings are measured against.
  const baselineResult = evaluateBaseline(evalDataset);
  const baseline = baselineResult.telemetry;

  const points = SENSITIVITY_LEVELS.map((level) => {
    // Plan on the perturbed forecast (what the scheduler believes)
    const forecastDataset = buildPerturbedForecastDataset(evalDataset, mlForecast, level);
    const planned = optimize(forecastDataset);

    // Evaluate the planned placements on REALIZED ACTUALS (honest assessment)
    const realizedRows = solveFlows(planned.placements, evalDataset);
    const violations = validateSchedule(realizedRows, evalDataset);
    const telemetry = computeTelemetry(realizedRows, evalDataset);

    // Honest disclosure beyond validateSchedule: the deterministic greedy
    // optimizer can leave a block appliance completely unscheduled when an
    // earlier-priority block (water heater) takes the only window slot that
    // fits it (for example, the water heater moving to the low-carbon midday
    // window leaves no valid 6-hour slot for the pool pump). validateSchedule
    // only inspects blocks that exist, so an all-zero placement is silent
    // there; we detect and disclose it here so the panel never implies a
    // dropped appliance ran. Detected on the planned placements (planning
    // belief), which is what the scheduler actually committed to.
    const unplacedApplianceIds = evalDataset.appliances
      .filter(
        (app) =>
          app.type === 'block' &&
          planned.placements[app.id].every((v) => v <= 1e-6)
      )
      .map((app) => app.id);
    for (const appId of unplacedApplianceIds) {
      const app = evalDataset.appliances.find((a) => a.id === appId);
      violations.push(
        app.name + ': left unscheduled by the optimizer (no valid window slot after higher-priority blocks were placed)'
      );
    }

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
      violationMessages: violations.map((v) => String(v)),
      unplacedApplianceIds,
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

  const evaluatedAtUserWeight = evaluationLambda === userLambda;
  const weightNote = evaluatedAtUserWeight
    ? 'Evaluated at your current carbon weight (lambda = ' + evaluationLambda.toFixed(2) + ' $/kg' +
      (userLambda === 0 ? ', bill-only' : '') + ').'
    : 'Evaluated at balanced carbon weight (lambda = ' + evaluationLambda.toFixed(2) +
      ' $/kg). Your current carbon weight is lambda = ' + userLambda.toFixed(2) + ' $/kg' +
      (userLambda === 0 ? ' (bill-only)' : '') +
      ', where forecast error changes no schedule decision on this scenario, so the balanced weight is shown to make the forecast-error impact on carbon-aware dispatch visible.';

  // P3-1 (v10.1): when the reference "base" forecast level itself leaves a
  // block appliance unscheduled, every delta vs base is measured against an
  // already-degraded reference schedule. Surface an explicit note so the
  // panel and print card never imply the base plan is clean.
  const baseUnscheduledNote =
    basePoint && basePoint.unplacedApplianceIds && basePoint.unplacedApplianceIds.length > 0
      ? 'Note: the base forecast plan itself leaves ' +
        basePoint.unplacedApplianceIds.map((id) => {
          const app = evalDataset.appliances.find((a) => a.id === id);
          return app ? app.name : id;
        }).join(', ') +
        ' unscheduled (no valid window slot after higher-priority blocks were placed), so all deltas vs base are measured against an already-degraded reference schedule.'
      : null;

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
    evaluationLambda,
    userLambda,
    evaluatedAtUserWeight,
    weightNote,
    baseUnscheduledNote,
    disclosure:
      weightNote +
      (baseUnscheduledNote ? ' ' + baseUnscheduledNote : '') +
      ' Each error level scales the ML solar and carbon forecasts by the shown ' +
      'multiplier, re-plans with the deterministic optimizer on that perturbed ' +
      'forecast, then evaluates the plan on the same realized actuals. ' +
      'Constraint violations are counted on actuals. Forecast error is a ' +
      'deterministic what-if scenario, not a prediction.',
  };
}

// ---------------------------------------------------------------------------
// Flatness detection and disclosed balanced-weight selection
// ---------------------------------------------------------------------------

// A sweep is flat when every error level realizes the same bill and the same
// carbon (within 1e-9): no forecast perturbation changed any schedule
// decision, so the panel would render a perfectly flat line.
export function isSensitivitySweepFlat(sweepResult) {
  if (!sweepResult || !sweepResult.points || sweepResult.points.length === 0) return true;
  const first = sweepResult.points[0];
  return sweepResult.points.every(
    (p) =>
      Math.abs(p.billUSD - first.billUSD) < 1e-9 &&
      Math.abs(p.carbonKG - first.carbonKG) < 1e-9
  );
}

// Compute the sensitivity sweep with honest disclosed weight selection:
//   1. Evaluate at the dataset's own (user) carbon weight.
//   2. If that sweep is flat (forecast error changes no schedule decision at
//      that weight), re-evaluate at each balanced candidate weight in order
//      and keep the first non-flat sweep.
//   3. If every candidate is also flat, keep the first candidate's sweep;
//      the disclosure states the evaluated weight either way.
// The returned result always carries evaluationLambda, userLambda,
// evaluatedAtUserWeight, and weightNote so the exact evaluated weight is
// disclosed in the UI, CSV export, and JSON report. Every number is computed
// deterministically by the real engine at the disclosed weight.
export function computeDisclosedSensitivitySweep(actualDataset, mlForecast) {
  const userSweep = computeSensitivitySweep(actualDataset, mlForecast);
  if (!isSensitivitySweepFlat(userSweep)) return userSweep;

  let firstCandidateSweep = null;
  for (const candidate of SENSITIVITY_BALANCED_LAMBDA_CANDIDATES) {
    const sweep = computeSensitivitySweep(actualDataset, mlForecast, {
      evaluationLambda: candidate,
    });
    if (firstCandidateSweep === null) firstCandidateSweep = sweep;
    if (!isSensitivitySweepFlat(sweep)) return sweep;
  }
  return firstCandidateSweep;
}

// ---------------------------------------------------------------------------
// OWASP-safe CSV export
// ---------------------------------------------------------------------------
// CSV formula injection neutralization: any cell whose first character is
// =, +, -, @, tab, CR, or LF is prefixed with a single quote so spreadsheet
// applications treat it as text, not a formula. This follows the OWASP CSV
// Injection prevention cheatsheet (all 7 trigger characters). Only the
// free-text label column is passed through sanitizeCSVCell; every numeric
// cell is emitted as a fixed-decimal number literal via toFixed, so a
// negative delta that begins with "-" is a valid negative number, not a
// formula-injection vector.

export function sanitizeCSVCell(value) {
  const s = String(value);
  if (/^[=+\-@\t\r\n]/.test(s)) return "'" + s;
  return s;
}

export const SENSITIVITY_CSV_HEADER =
  'error_level,solar_multiplier,carbon_multiplier,bill_usd,carbon_kg,peak_import_kw,on_peak_import_kwh,solar_self_consumption_pct,violation_count,bill_savings_vs_baseline_usd,carbon_savings_vs_baseline_kg,bill_delta_vs_base_usd,carbon_delta_vs_base_kg,evaluation_lambda';

export function sensitivityToCSV(sweepResult) {
  const lines = [SENSITIVITY_CSV_HEADER];
  const evaluationLambda = sweepResult.evaluationLambda !== undefined ? sweepResult.evaluationLambda : 0;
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
        evaluationLambda.toFixed(2),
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

  // Disclose the evaluated carbon weight whenever it differs from the
  // user's own weight, so the printed card never implies the sweep ran at
  // a weight it did not run at.
  const weightSuffix =
    sweepResult.evaluatedAtUserWeight === false
      ? ' Evaluated at balanced carbon weight lambda = ' +
        (sweepResult.evaluationLambda !== undefined ? sweepResult.evaluationLambda.toFixed(2) : '0.00') +
        ' $/kg (user weight lambda = ' +
        (sweepResult.userLambda !== undefined ? sweepResult.userLambda.toFixed(2) : '0.00') +
        ' $/kg).'
      : '';

  // P3-1 (v10.1): when the base forecast level itself carries an unscheduled
  // appliance, append an explicit note so the printed deltas are transparently
  // interpreted against a degraded base reference.
  const baseNoteSuffix =
    sweepResult.baseUnscheduledNote ? ' ' + sweepResult.baseUnscheduledNote : '';

  if (absDelta < 0.005) {
    return (
      'Forecast sensitivity: plan is stable across +/-20% solar and carbon ' +
      'forecast error (worst case under $0.01/day vs base forecast).' +
      weightSuffix +
      baseNoteSuffix
    );
  }

  const direction = worstDelta > 0 ? 'more' : 'less';
  return (
    'Forecast sensitivity: worst-case $' + absDelta.toFixed(2) + '/day ' + direction +
    ' than base forecast at ' + worst.label + ' error (bill $' + worst.billUSD.toFixed(2) +
    ' vs $' + base.billUSD.toFixed(2) + ').' +
    weightSuffix +
    baseNoteSuffix
  );
}

// Build a compact honesty statement about violation behavior across the sweep.
// Returns a display-ready string describing whether any error level introduced
// constraint violations (including optimizer-unscheduled block appliances,
// which validateSchedule alone does not detect) when evaluated on actuals.
export function buildSensitivityViolationSummary(sweepResult) {
  if (!sweepResult || !sweepResult.points) return '';
  const withViolations = sweepResult.points.filter((p) => p.violationCount > 0);
  if (withViolations.length === 0) {
    return 'Zero constraint violations at every error level when evaluated on actuals.';
  }
  const parts = withViolations.map((p) => {
    const messages = p.violationMessages && p.violationMessages.length > 0
      ? p.violationMessages.join('; ')
      : p.violationCount + ' violation(s)';
    return p.label + ': ' + messages;
  });
  return 'Constraint violations on actuals at ' + parts.join(' | ') + '.';
}
