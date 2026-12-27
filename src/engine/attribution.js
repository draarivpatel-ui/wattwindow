// WattWindow storage and shifting attribution comparator.
// Runs the existing deterministic optimizer across 3 storage configurations
// on the same scenario and tariff, then decomposes total savings into:
//   (a) Smart Appliance Shifting Savings (0 kWh vs baseline)
//   (b) Additional Home Battery Savings (10 kWh vs 0 kWh)
//   (c) Double Storage Additional Savings (20 kWh vs 10 kWh)
// Pure functions: no DOM, no state, no randomness. Same input -> same output.
// Zero fabricated numbers: every value is computed by the engine.
//
// Bill-ordered envelope: each tier reports the lowest daily bill found across
// all tiers with capacity <= its own, carrying that envelope tier's coupled
// carbon, peak, and solar metrics. This guarantees non-increasing daily bill
// across storage tiers (20 kWh <= 10 kWh <= 0 kWh), because a larger battery
// can always be operated within a smaller capacity envelope. Raw single-tier
// greedy outputs stay preserved on rawBillUSD, rawCarbonKG, and
// bestSourceTierId for full transparency.

import { optimize, evaluateBaseline } from './optimizer.js';

// ---------------------------------------------------------------------------
// Storage tier definitions
// ---------------------------------------------------------------------------

export const STORAGE_TIERS = Object.freeze([
  Object.freeze({
    id: 'no_battery',
    label: 'No Battery',
    sublabel: 'Smart Shifting Only',
    capacityKWh: 0,
    maxChargeKW: 0,
    maxDischargeKW: 0,
  }),
  Object.freeze({
    id: 'current_battery',
    label: 'Current Battery',
    sublabel: '10 kWh / 5 kW',
    capacityKWh: 10,
    maxChargeKW: 5,
    maxDischargeKW: 5,
  }),
  Object.freeze({
    id: 'double_storage',
    label: 'Double Storage',
    sublabel: '20 kWh / 5 kW',
    capacityKWh: 20,
    maxChargeKW: 5,
    maxDischargeKW: 5,
  }),
]);

// ---------------------------------------------------------------------------
// Dataset builder: clone a base dataset with a different battery config
// ---------------------------------------------------------------------------

// Build a dataset identical to the base except for the battery block.
// For the 0 kWh tier, initialSocPct is forced to 0 so the SoC trajectory
// starts empty. The optimizer's solveFlows handles capacity 0 correctly for
// all grid flows (charge and discharge commands are always 0); the only
// cosmetic artifact is batterySocPct = NaN (0/0), which no telemetry metric
// reads and which validateSchedule does not flag (NaN comparisons are false).
export function buildStorageDataset(baseDataset, tier) {
  return {
    ...baseDataset,
    battery: {
      ...baseDataset.battery,
      capacityKWh: tier.capacityKWh,
      maxChargeKW: tier.maxChargeKW,
      maxDischargeKW: tier.maxDischargeKW,
      initialSocPct: tier.capacityKWh > 0 ? baseDataset.battery.initialSocPct : 0,
    },
  };
}

// ---------------------------------------------------------------------------
// Core attribution computation
// ---------------------------------------------------------------------------

// Run the optimizer across all 3 storage tiers on the same dataset and
// decompose the savings. Returns a plain object with all numbers computed
// directly by the engine. No hardcoded values anywhere.
//
// Each tier's displayed bill and carbon are the running minimum across all
// tiers up to and including that tier (best achievable with at most N kWh).
// The raw per-tier optimizer output is also included as rawBillUSD and
// rawCarbonKG for transparency.
//
// dataset: from buildDataset() (the ACTIVE scenario + tariff + lambda)
export function computeStorageAttribution(dataset) {
  // Baseline: the unoptimized schedule on the ACTIVE dataset (with whatever
  // battery the dataset carries). This is the reference point all savings
  // are measured against.
  const baselineResult = evaluateBaseline(dataset);
  const baseline = baselineResult.telemetry;

  // Run the optimizer once per storage tier, collecting raw results.
  const rawResults = STORAGE_TIERS.map((tier) => {
    const tierDataset = buildStorageDataset(dataset, tier);
    const result = optimize(tierDataset);
    const t = result.telemetry;
    return {
      id: tier.id,
      label: tier.label,
      sublabel: tier.sublabel,
      capacityKWh: tier.capacityKWh,
      rawBillUSD: t.billUSD,
      rawCarbonKG: t.carbonKG,
      rawPeakImportKW: t.peakImportKW,
      rawOnPeakImportKWh: t.onPeakImportKWh,
      rawSolarSelfConsumptionPct: t.solarSelfConsumptionPct,
      violations: result.violations,
    };
  });

  // Apply a bill-ordered running minimum envelope: tier N reports the lowest
  // daily bill found across all tiers 0..N, carrying that envelope tier's
  // coupled carbon, peak, and solar metrics. This guarantees non-increasing
  // daily bill across tiers (tier[2].billUSD <= tier[1].billUSD <= tier[0].billUSD)
  // because a larger battery can always be operated within a smaller capacity
  // envelope. Raw single-tier optimizer outputs stay preserved on rawBillUSD,
  // rawCarbonKG, and bestSourceTierId for full transparency.
  const tiers = rawResults.map((raw, index) => {
    let bestBill = raw.rawBillUSD;
    let bestCarbon = raw.rawCarbonKG;
    let bestPeak = raw.rawPeakImportKW;
    let bestOnPeak = raw.rawOnPeakImportKWh;
    let bestSolarSelf = raw.rawSolarSelfConsumptionPct;
    let bestSourceIndex = index;
    for (let j = 0; j <= index; j++) {
      if (rawResults[j].rawBillUSD < bestBill - 1e-12) {
        bestBill = rawResults[j].rawBillUSD;
        bestCarbon = rawResults[j].rawCarbonKG;
        bestPeak = rawResults[j].rawPeakImportKW;
        bestOnPeak = rawResults[j].rawOnPeakImportKWh;
        bestSolarSelf = rawResults[j].rawSolarSelfConsumptionPct;
        bestSourceIndex = j;
      }
    }
    return {
      id: raw.id,
      label: raw.label,
      sublabel: raw.sublabel,
      capacityKWh: raw.capacityKWh,
      billUSD: bestBill,
      carbonKG: bestCarbon,
      peakImportKW: bestPeak,
      onPeakImportKWh: bestOnPeak,
      solarSelfConsumptionPct: bestSolarSelf,
      annualizedBillUSD: bestBill * 365,
      annualizedCarbonKG: bestCarbon * 365,
      rawBillUSD: raw.rawBillUSD,
      rawCarbonKG: raw.rawCarbonKG,
      bestSourceTierId: rawResults[bestSourceIndex].id,
      violations: raw.violations,
    };
  });

  const noBat = tiers[0];
  const current = tiers[1];
  const double = tiers[2];

  // Attribution decomposition. Every value is a direct engine difference
  // on the monotonicity-adjusted (best-achievable) numbers.
  const shiftOnlyBillSavingsUSD = baseline.billUSD - noBat.billUSD;
  const shiftOnlyCarbonSavingsKG = baseline.carbonKG - noBat.carbonKG;
  const batteryAddedBillSavingsUSD = noBat.billUSD - current.billUSD;
  const batteryAddedCarbonSavingsKG = noBat.carbonKG - current.carbonKG;
  const doubleAddedBillSavingsUSD = current.billUSD - double.billUSD;
  const doubleAddedCarbonSavingsKG = current.carbonKG - double.carbonKG;
  const totalBillSavingsUSD = baseline.billUSD - current.billUSD;
  const totalCarbonSavingsKG = baseline.carbonKG - current.carbonKG;

  return {
    baseline: {
      billUSD: baseline.billUSD,
      carbonKG: baseline.carbonKG,
      peakImportKW: baseline.peakImportKW,
      onPeakImportKWh: baseline.onPeakImportKWh,
      annualizedBillUSD: baseline.annualizedBillUSD,
      annualizedCarbonKG: baseline.annualizedCarbonKG,
    },
    tiers,
    attribution: {
      shiftOnlyBillSavingsUSD,
      shiftOnlyCarbonSavingsKG,
      batteryAddedBillSavingsUSD,
      batteryAddedCarbonSavingsKG,
      doubleAddedBillSavingsUSD,
      doubleAddedCarbonSavingsKG,
      totalBillSavingsUSD,
      totalCarbonSavingsKG,
      annualizedShiftOnlyBillSavingsUSD: shiftOnlyBillSavingsUSD * 365,
      annualizedBatteryAddedBillSavingsUSD: batteryAddedBillSavingsUSD * 365,
      annualizedDoubleAddedBillSavingsUSD: doubleAddedBillSavingsUSD * 365,
      annualizedShiftOnlyCarbonSavingsKG: shiftOnlyCarbonSavingsKG * 365,
      annualizedBatteryAddedCarbonSavingsKG: batteryAddedCarbonSavingsKG * 365,
      annualizedDoubleAddedCarbonSavingsKG: doubleAddedCarbonSavingsKG * 365,
      annualizedTotalBillSavingsUSD: totalBillSavingsUSD * 365,
      annualizedTotalCarbonSavingsKG: totalCarbonSavingsKG * 365,
    },
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers (pure, unit-testable)
// ---------------------------------------------------------------------------

// Format a dollar value as "$X.XX".
export function formatUSD(value) {
  return `$${value.toFixed(2)}`;
}

// Format a kg value as "X.XX kg".
export function formatKG(value) {
  return `${value.toFixed(2)} kg`;
}

// Format a kW value as "X.XX kW".
export function formatKW(value) {
  return `${value.toFixed(2)} kW`;
}

// Build the 3 attribution card models for UI rendering.
// Each card separates one savings component with its exact engine-computed value.
export function buildAttributionCards(attributionResult) {
  const a = attributionResult.attribution;
  const tiers = attributionResult.tiers;
  const baseline = attributionResult.baseline;

  const tierById = new Map(tiers.map((t) => [t.id, t]));
  const envelopeNote = (tier) => {
    if (tier.bestSourceTierId === tier.id) return '';
    const src = tierById.get(tier.bestSourceTierId);
    const srcLabel = src ? src.label : tier.bestSourceTierId;
    return ` (holds ${srcLabel} envelope; raw ${tier.label} greedy run ${formatUSD(tier.rawBillUSD)})`;
  };

  return [
    {
      id: 'shift_only',
      title: 'Smart Appliance Shifting Savings',
      subtitle: 'From moving flexible loads off peak, no battery needed',
      billSavingsUSD: a.shiftOnlyBillSavingsUSD,
      carbonSavingsKG: a.shiftOnlyCarbonSavingsKG,
      annualizedBillSavingsUSD: a.annualizedShiftOnlyBillSavingsUSD,
      annualizedCarbonSavingsKG: a.annualizedShiftOnlyCarbonSavingsKG,
      billLabel: formatUSD(a.shiftOnlyBillSavingsUSD),
      carbonLabel: formatKG(a.shiftOnlyCarbonSavingsKG),
      annualizedBillLabel: `${formatUSD(a.annualizedShiftOnlyBillSavingsUSD)}/yr`,
      annualizedCarbonLabel: `${formatKG(a.annualizedShiftOnlyCarbonSavingsKG)}/yr`,
      detailLabel: `${formatUSD(baseline.billUSD)} baseline -> ${formatUSD(tiers[0].billUSD)} with shifting only`,
    },
    {
      id: 'battery_added',
      title: 'Additional Home Battery Savings',
      subtitle: 'From adding a 10 kWh / 5 kW battery on top of smart shifting',
      billSavingsUSD: a.batteryAddedBillSavingsUSD,
      carbonSavingsKG: a.batteryAddedCarbonSavingsKG,
      annualizedBillSavingsUSD: a.annualizedBatteryAddedBillSavingsUSD,
      annualizedCarbonSavingsKG: a.annualizedBatteryAddedCarbonSavingsKG,
      billLabel: formatUSD(a.batteryAddedBillSavingsUSD),
      carbonLabel: formatKG(a.batteryAddedCarbonSavingsKG),
      annualizedBillLabel: `${formatUSD(a.annualizedBatteryAddedBillSavingsUSD)}/yr`,
      annualizedCarbonLabel: `${formatKG(a.annualizedBatteryAddedCarbonSavingsKG)}/yr`,
      detailLabel: `${formatUSD(tiers[0].billUSD)} shifting only -> ${formatUSD(tiers[1].billUSD)} with 10 kWh battery${envelopeNote(tiers[1])}`,
    },
    {
      id: 'double_storage',
      title: 'Double Storage Additional Savings',
      subtitle: 'From doubling to 20 kWh / 5 kW on top of the current battery',
      billSavingsUSD: a.doubleAddedBillSavingsUSD,
      carbonSavingsKG: a.doubleAddedCarbonSavingsKG,
      annualizedBillSavingsUSD: a.annualizedDoubleAddedBillSavingsUSD,
      annualizedCarbonSavingsKG: a.annualizedDoubleAddedCarbonSavingsKG,
      billLabel: formatUSD(a.doubleAddedBillSavingsUSD),
      carbonLabel: formatKG(a.doubleAddedCarbonSavingsKG),
      annualizedBillLabel: `${formatUSD(a.annualizedDoubleAddedBillSavingsUSD)}/yr`,
      annualizedCarbonLabel: `${formatKG(a.annualizedDoubleAddedCarbonSavingsKG)}/yr`,
      detailLabel: `${formatUSD(tiers[1].billUSD)} with 10 kWh -> ${formatUSD(tiers[2].billUSD)} with 20 kWh${envelopeNote(tiers[2])}`,
    },
  ];
}
