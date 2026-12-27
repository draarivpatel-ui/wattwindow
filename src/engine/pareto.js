// WattWindow Bill vs Carbon Pareto frontier explorer.
// Runs the existing deterministic optimizer live across 5 carbon-weight
// (lambda) settings on the active dataset, computing exact daily bill,
// daily carbon, savings vs baseline, and the marginal abatement cost
// ($/tonne CO2) for each point on the frontier.
// Pure functions: no DOM, no state, no randomness. Same input -> same output.
// Zero fabricated numbers: every value is computed by the engine.
//
// Marginal abatement cost (MAC) is measured moving from Bill-First (lambda=0)
// to each lower-carbon point:
//   MAC ($/tonne) = (bill_point - bill_billFirst) / (carbon_billFirst - carbon_point) * 1000
// When carbon drops with zero or negative extra bill cost, the point is a
// co-benefit (saves money AND carbon) and MAC is honestly reported as $0/t.

import { optimize, evaluateBaseline } from './optimizer.js';

// ---------------------------------------------------------------------------
// Carbon-weight sweep definitions (alpha: 0% Bill-First to 100% Carbon-First)
// ---------------------------------------------------------------------------

export const PARETO_WEIGHTS = Object.freeze([
  Object.freeze({ lambda: 0.0, id: 'bill_first', label: 'Bill-First', pctLabel: '0%', shortLabel: 'Bill-First 0%' }),
  Object.freeze({ lambda: 0.25, id: 'cost_leaning', label: 'Cost-Leaning', pctLabel: '25%', shortLabel: '25%' }),
  Object.freeze({ lambda: 0.5, id: 'balanced', label: 'Balanced', pctLabel: '50%', shortLabel: 'Balanced 50%' }),
  Object.freeze({ lambda: 0.75, id: 'carbon_leaning', label: 'Carbon-Leaning', pctLabel: '75%', shortLabel: '75%' }),
  Object.freeze({ lambda: 1.0, id: 'carbon_first', label: 'Carbon-First', pctLabel: '100%', shortLabel: 'Carbon-First 100%' }),
]);

// ---------------------------------------------------------------------------
// Dataset builder: clone a base dataset with a different carbon weight
// ---------------------------------------------------------------------------

// Build a dataset identical to the base except for the lambda (carbon weight).
// All other fields (tariff, solar, carbon, battery, appliances, EV target)
// are preserved exactly so every sweep point is directly comparable.
export function buildParetoDataset(baseDataset, lambda) {
  return {
    ...baseDataset,
    lambda,
  };
}

// ---------------------------------------------------------------------------
// Core Pareto frontier computation
// ---------------------------------------------------------------------------

// Run the optimizer across all 5 carbon-weight settings on the same dataset
// and compute the full frontier with marginal abatement costs.
// Returns a plain object with all numbers computed directly by the engine.
//
// dataset: from buildDataset() (the ACTIVE scenario + tariff + battery).
//   The dataset's own lambda is ignored; each sweep point sets its own.
export function computeParetoFrontier(dataset) {
  // Baseline: the unoptimized schedule on the ACTIVE dataset. This is the
  // reference point all savings are measured against. The baseline does not
  // depend on lambda (it is the naive schedule), so we evaluate it once on
  // the dataset as passed.
  const baselineResult = evaluateBaseline(dataset);
  const baseline = baselineResult.telemetry;

  // Run the optimizer once per carbon-weight setting.
  const points = PARETO_WEIGHTS.map((w) => {
    const sweepDataset = buildParetoDataset(dataset, w.lambda);
    const result = optimize(sweepDataset);
    const t = result.telemetry;
    return {
      id: w.id,
      label: w.label,
      pctLabel: w.pctLabel,
      shortLabel: w.shortLabel,
      lambda: w.lambda,
      billUSD: t.billUSD,
      carbonKG: t.carbonKG,
      peakImportKW: t.peakImportKW,
      onPeakImportKWh: t.onPeakImportKWh,
      solarSelfConsumptionPct: t.solarSelfConsumptionPct,
      annualizedBillUSD: t.annualizedBillUSD,
      annualizedCarbonKG: t.annualizedCarbonKG,
      billSavingsUSD: baseline.billUSD - t.billUSD,
      carbonSavingsKG: baseline.carbonKG - t.carbonKG,
      violations: result.violations,
    };
  });

  // Marginal abatement cost: moving from Bill-First (index 0, lambda=0) to
  // each point. MAC = extra daily bill / daily kg CO2 avoided, scaled to
  // $/tonne (x1000). Three honest cases:
  //   - deltaCarbon <= 0: no abatement (carbon flat or rising). MAC null.
  //   - deltaCarbon > 0 and deltaBill <= 0: co-benefit. Carbon drops AND the
  //     bill does not rise. MAC = 0, labeled "Co-benefit".
  //   - deltaCarbon > 0 and deltaBill > 0: MAC = deltaBill/deltaCarbon*1000.
  const billFirst = points[0];
  for (const p of points) {
    const deltaBill = p.billUSD - billFirst.billUSD;
    const deltaCarbon = billFirst.carbonKG - p.carbonKG;
    p.deltaBillVsBillFirstUSD = deltaBill;
    p.deltaCarbonVsBillFirstKG = deltaCarbon;

    if (p === billFirst) {
      // Reference point: no movement, MAC undefined.
      p.marginalAbatementCostUSDPerTonne = null;
      p.abatementLabel = 'Reference point';
      p.isCoBenefit = false;
    } else if (deltaCarbon <= 1e-12) {
      // No carbon reduction vs Bill-First (flat or higher carbon).
      p.marginalAbatementCostUSDPerTonne = null;
      p.abatementLabel = deltaCarbon < -1e-12 ? 'Carbon increases vs Bill-First' : 'No carbon change vs Bill-First';
      p.isCoBenefit = false;
    } else if (deltaBill <= 1e-12) {
      // Carbon drops with zero or negative extra bill: co-benefit.
      p.marginalAbatementCostUSDPerTonne = 0;
      p.abatementLabel = 'Co-benefit (saves money & carbon)';
      p.isCoBenefit = true;
    } else {
      const mac = (deltaBill / deltaCarbon) * 1000;
      p.marginalAbatementCostUSDPerTonne = mac;
      p.abatementLabel = `$${mac.toFixed(0)}/tonne CO2`;
      p.isCoBenefit = false;
    }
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
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers (pure, unit-testable)
// ---------------------------------------------------------------------------

// Format a marginal abatement cost for display.
// Returns the pre-computed abatementLabel from the point.
export function formatAbatementLabel(point) {
  return point.abatementLabel;
}

// Build display-ready summary rows for the frontier table / print card.
// Each row: { label, billLabel, carbonLabel, savingsLabel, macLabel }.
export function buildParetoSummaryRows(paretoResult) {
  return paretoResult.points.map((p) => ({
    id: p.id,
    label: p.label,
    pctLabel: p.pctLabel,
    billLabel: `$${p.billUSD.toFixed(2)}`,
    carbonLabel: `${p.carbonKG.toFixed(2)} kg`,
    billSavingsLabel: `$${p.billSavingsUSD.toFixed(2)}`,
    carbonSavingsLabel: `${p.carbonSavingsKG.toFixed(2)} kg`,
    macLabel: p.abatementLabel,
    isCoBenefit: p.isCoBenefit,
  }));
}
