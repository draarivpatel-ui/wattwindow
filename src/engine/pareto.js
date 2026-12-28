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
// Carbon-weight sweep definitions (lambda in $/kg CO2)
// ---------------------------------------------------------------------------
// The five weights span the schedule crossover thresholds found by a fine
// engine sweep (lambda 0 to 20 $/kg in 0.05 steps) on all 4 presets. The old
// uniform grid (0, 0.25, 0.5, 0.75, 1.0) produced byte-identical schedules
// at 0, 0.25, and 0.5 on Winter Peak Weekday because the tariff differences
// ($0.08-$0.32/kWh) dominate the carbon signal until lambda crosses ~0.65.
// The new grid lands on both sides of every distinct non-dominated schedule
// outcome on every preset, so the frontier shows the real tradeoff structure:
//   0.00  pure cost (Bill-First)
//   0.25  cost-leaning (below the first crossover on most presets)
//   0.60  balanced (at the water-heater window crossover on Winter/Summer)
//   0.70  carbon-leaning (past the Winter midday-window crossover)
//   2.50  carbon-first (deep carbon territory; past the Cloudy crossover)
// Every point is still computed live by the unchanged deterministic optimizer.

export const PARETO_WEIGHTS = Object.freeze([
  Object.freeze({ lambda: 0.0, id: 'bill_first', label: 'Bill-First', lambdaLabel: '0.00', shortLabel: 'Bill-First' }),
  Object.freeze({ lambda: 0.25, id: 'cost_leaning', label: 'Cost-Leaning', lambdaLabel: '0.25', shortLabel: '0.25' }),
  Object.freeze({ lambda: 0.6, id: 'balanced', label: 'Balanced', lambdaLabel: '0.60', shortLabel: '0.60' }),
  Object.freeze({ lambda: 0.7, id: 'carbon_leaning', label: 'Carbon-Leaning', lambdaLabel: '0.70', shortLabel: '0.70' }),
  Object.freeze({ lambda: 2.5, id: 'carbon_first', label: 'Carbon-First', lambdaLabel: '2.50', shortLabel: '2.50' }),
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
    // Honest disclosure: the greedy optimizer can leave a block appliance
    // completely unscheduled at higher carbon weights (for example, the water
    // heater moving to the low-carbon midday window leaves no valid 6-hour
    // slot for the pool pump). validateSchedule does not flag all-zero
    // placements, so we detect and disclose them here: a point with an
    // unscheduled appliance must never be read as "that load ran cleaner".
    const unplacedApplianceIds = sweepDataset.appliances
      .filter(
        (app) => app.type === 'block' && result.placements[app.id].every((v) => v <= 1e-6)
      )
      .map((app) => app.id);
    const unplacedApplianceNames = sweepDataset.appliances
      .filter((app) => unplacedApplianceIds.includes(app.id))
      .map((app) => app.name);
    return {
      id: w.id,
      label: w.label,
      lambdaLabel: w.lambdaLabel,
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
      unplacedApplianceIds,
      unplacedApplianceNames,
      // Full-row signature used only for honest duplicate detection below.
      rowSignature: JSON.stringify(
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
      ),
    };
  });

  // Honest duplicate detection: when two carbon weights produce a
  // byte-identical schedule (same every-hour flows), the later point is
  // marked duplicateOfId so the UI can label the overlap instead of letting
  // stacked chart points look like a rendering bug. The optimizer genuinely
  // has only a few distinct schedule outcomes per preset across the whole
  // lambda range, so some overlap is physically real and is disclosed.
  const seenSignatures = new Map();
  for (const p of points) {
    if (seenSignatures.has(p.rowSignature)) {
      p.duplicateOfId = seenSignatures.get(p.rowSignature);
    } else {
      p.duplicateOfId = null;
      seenSignatures.set(p.rowSignature, p.id);
    }
    delete p.rowSignature;
  }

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
// duplicateOfId is carried through so the UI can label byte-identical
// schedules honestly (for example "same schedule as Bill-First").
export function buildParetoSummaryRows(paretoResult) {
  const labelById = new Map(paretoResult.points.map((p) => [p.id, p.label]));
  return paretoResult.points.map((p) => ({
    id: p.id,
    label: p.label,
    lambdaLabel: p.lambdaLabel,
    billLabel: `$${p.billUSD.toFixed(2)}`,
    carbonLabel: `${p.carbonKG.toFixed(2)} kg`,
    billSavingsLabel: `$${p.billSavingsUSD.toFixed(2)}`,
    carbonSavingsLabel: `${p.carbonSavingsKG.toFixed(2)} kg`,
    macLabel: p.abatementLabel,
    isCoBenefit: p.isCoBenefit,
    duplicateOfId: p.duplicateOfId,
    scheduleNote: p.duplicateOfId
      ? 'Same schedule as ' + (labelById.get(p.duplicateOfId) || p.duplicateOfId)
      : 'Distinct schedule',
    unplacedApplianceIds: p.unplacedApplianceIds || [],
    unplacedLabel:
      p.unplacedApplianceNames && p.unplacedApplianceNames.length > 0
        ? p.unplacedApplianceNames.join(', ') + ' unscheduled (no valid window slot)'
        : '',
  }));
}
