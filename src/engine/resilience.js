// WattWindow Winter Peak-Demand & Grid-Event Resilience Simulator.
// Stress-tests a household's optimized appliance schedule against a 4-hour
// winter grid-emergency event, comparing three strategies on exact kW peak
// clipping, grid-stress kWh shed, bill surge avoided ($), and CO2 avoided (kg):
//   1. Baseline Unshifted Load      (naive evening timing, greedy battery)
//   2. WattWindow Shifted Load       (optimizer on normal tariff, greedy battery)
//   3. Shifted + Battery Reserve     (optimizer + battery pre-positioned for the event)
//
// All three strategies plan on the BASE dataset (normal time-of-use tariff).
// The grid event is a surprise: only the reserve strategy's battery knows the
// event window in advance and holds capacity for it. Event-window metrics
// apply the scenario's surge pricing, surge carbon intensity, and (when set)
// a hard grid import cap during evaluation.
//
// All modeled grid events are deterministic planning scenarios, not predictions.
// Zero randomness. Same input -> byte-identical output, always.
// Pure functions: no DOM, no state, no Math.random(), no external URLs.

import { HOURS } from './presets.js';
import { optimize, evaluateBaseline } from './optimizer.js';

// ---------------------------------------------------------------------------
// Grid-event scenario definitions (deterministic planning scenarios)
// ---------------------------------------------------------------------------
// Each scenario models a 4-hour winter grid emergency. The surge price and
// surge carbon intensity represent emergency peaker-plant generation during
// the event window. The gridCapKW (when set) models a transformer-level
// import ceiling; import above the cap is unserved load (honestly reported).

export const RESILIENCE_SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'peak_demand_alert',
    name: 'Peak Demand Alert',
    shortLabel: 'Peak Alert',
    description: 'Utility issues a 4-hour evening peak demand alert. Emergency peaker plants set surge pricing and high carbon intensity from 17:00 to 21:00.',
    startHour: 17,
    endHour: 21, // exclusive: hours 17, 18, 19, 20
    surgePriceUSDPerKWh: 0.55,
    surgeCarbonKGPerKWh: 0.75,
    gridCapKW: null,
  }),
  Object.freeze({
    id: 'extreme_cold_snap',
    name: 'Extreme Cold Snap',
    shortLabel: 'Cold Snap',
    description: 'A polar vortex drives record heating demand. The grid issues a 4-hour morning conservation alert from 06:00 to 10:00 with surge pricing and peaker-plant carbon.',
    startHour: 6,
    endHour: 10, // exclusive: hours 6, 7, 8, 9
    surgePriceUSDPerKWh: 0.48,
    surgeCarbonKGPerKWh: 0.68,
    gridCapKW: null,
  }),
  Object.freeze({
    id: 'transformer_brownout',
    name: 'Transformer Brownout Cap',
    shortLabel: 'Brownout Cap',
    description: 'A neighborhood transformer hits its limit. A hard 3.0 kW import cap applies from 18:00 to 22:00. Import above the cap is unserved load.',
    startHour: 18,
    endHour: 22, // exclusive: hours 18, 19, 20, 21
    surgePriceUSDPerKWh: 0.62,
    surgeCarbonKGPerKWh: 0.82,
    gridCapKW: 3.0,
  }),
  Object.freeze({
    id: 'winter_evening_ramp',
    name: 'Winter Evening Ramp',
    shortLabel: 'Evening Ramp',
    description: 'Solar drops to zero as heating load ramps up. A 4-hour evening flexibility event runs from 16:00 to 20:00 with elevated pricing and carbon.',
    startHour: 16,
    endHour: 20, // exclusive: hours 16, 17, 18, 19
    surgePriceUSDPerKWh: 0.50,
    surgeCarbonKGPerKWh: 0.70,
    gridCapKW: null,
  }),
]);

export const RESILIENCE_SCENARIO_ORDER = Object.freeze(
  RESILIENCE_SCENARIOS.map((s) => s.id)
);

export const DEFAULT_RESILIENCE_SCENARIO = 'peak_demand_alert';

export function getResilienceScenario(id) {
  const s = RESILIENCE_SCENARIOS.find((sc) => sc.id === id);
  if (!s) throw new Error('Unknown resilience scenario: ' + id);
  return s;
}

// ---------------------------------------------------------------------------
// Reserve flow solver: shifted placements + demand-response battery discharge
// ---------------------------------------------------------------------------
// A standalone deterministic chronological solver. The battery knows the
// event window in advance: during non-event hours it charges from excess
// solar only (held in reserve, no price-based discharge). During event hours
// it discharges at the maximum sustainable rate to minimize grid import.
// Rows carry the same shape as solveFlows rows plus unservedKW and inEvent.

const TOL = 1e-9;

function computeTotalLoad(placements, dataset) {
  const totalLoad = new Array(HOURS).fill(0);
  for (let h = 0; h < HOURS; h++) {
    let load = dataset.baseLoadKW;
    for (const app of dataset.appliances) {
      load += placements[app.id][h] || 0;
    }
    totalLoad[h] = load;
  }
  return totalLoad;
}

function solveReserveFlows(placements, dataset, scenario) {
  const bat = dataset.battery;
  const cap = bat.capacityKWh;
  const etaC = bat.etaC;
  const etaD = bat.etaD;
  const totalLoad = computeTotalLoad(placements, dataset);
  const inEvent = (h) => h >= scenario.startHour && h < scenario.endHour;

  const rows = [];
  let socKWh = (bat.initialSocPct / 100) * cap;

  for (let h = 0; h < HOURS; h++) {
    const solar = dataset.solar[h];
    const load = totalLoad[h];
    let charge = 0;
    let discharge = 0;

    if (inEvent(h)) {
      // Event hour: discharge at max sustainable rate to support the grid.
      const netLoad = Math.max(0, load - solar);
      discharge = Math.min(netLoad, bat.maxDischargeKW, socKWh * etaD);
      if (discharge < 0) discharge = 0;
    } else {
      // Non-event hour: charge from excess solar only (battery held in reserve).
      const excess = solar - load;
      if (excess > TOL) {
        const roomKWh = cap - socKWh;
        charge = Math.min(excess, bat.maxChargeKW, roomKWh / etaC);
        if (charge < 0) charge = 0;
      }
    }

    socKWh += charge * etaC;
    socKWh -= discharge / etaD;
    socKWh = Math.max(0, Math.min(cap, socKWh));

    const netAfterBattery = load + charge - solar - discharge;
    let importKW = 0;
    let exportKW = 0;
    if (netAfterBattery > 0) {
      importKW = netAfterBattery;
    } else {
      exportKW = -netAfterBattery;
    }

    rows.push({
      hour: h,
      solarKW: solar,
      gridImportKW: importKW,
      gridExportKW: exportKW,
      batteryChargeKW: charge,
      batteryDischargeKW: discharge,
      batterySocPct: (socKWh / cap) * 100,
      unservedKW: 0,
      totalLoadKW: load,
      priceUSD: dataset.tariff[h],
      feedInUSD: dataset.feedIn,
      carbonKG: dataset.carbon[h],
      inEvent: inEvent(h),
    });
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Event-window metrics for a set of solved rows
// ---------------------------------------------------------------------------
// Applies the scenario's surge pricing, surge carbon intensity, and (when
// set) the hard grid import cap to the event-window hours. Import above the
// cap is counted as unserved load and excluded from served import.
function computeEventMetrics(rows, scenario, dataset) {
  let peakImportKW = 0;
  let eventImportKWh = 0;
  let eventCostUSD = 0;
  let eventCarbonKG = 0;
  let unservedKWh = 0;

  for (const row of rows) {
    if (row.hour < scenario.startHour || row.hour >= scenario.endHour) continue;

    let servedImportKW = row.gridImportKW;
    let hourUnservedKW = 0;
    if (scenario.gridCapKW !== null && servedImportKW > scenario.gridCapKW) {
      hourUnservedKW = servedImportKW - scenario.gridCapKW;
      servedImportKW = scenario.gridCapKW;
    }

    if (servedImportKW > peakImportKW) peakImportKW = servedImportKW;
    eventImportKWh += servedImportKW;
    eventCostUSD += servedImportKW * scenario.surgePriceUSDPerKWh - row.gridExportKW * dataset.feedIn;
    eventCarbonKG += servedImportKW * scenario.surgeCarbonKGPerKWh - row.gridExportKW * scenario.surgeCarbonKGPerKWh;
    unservedKWh += hourUnservedKW;
  }

  return { peakImportKW, eventImportKWh, eventCostUSD, eventCarbonKG, unservedKWh };
}

// ---------------------------------------------------------------------------
// Core comparison: three strategies across the event window
// ---------------------------------------------------------------------------
// dataset: from buildDataset() (the ACTIVE scenario + tariff + battery).
// scenarioId: one of RESILIENCE_SCENARIO_ORDER.
//
// All three strategies plan on the BASE dataset (normal tariff). The grid
// event is a surprise during evaluation:
//   Strategy 1 (Baseline Unshifted Load): naive appliance placements from
//     buildBaselinePlacements, flows solved by the core solveFlows (greedy
//     battery on normal prices). The home runs its normal evening routine.
//   Strategy 2 (WattWindow Shifted Load): the deterministic optimizer runs
//     on the base dataset. Flexible loads move to normally-cheap hours and
//     the battery cycles greedily on normal prices. The optimizer does not
//     know about the upcoming event.
//   Strategy 3 (Shifted + Battery Reserve): the same optimized placements,
//     but flows are re-solved with the battery enrolled in demand response.
//     It holds reserve during non-event hours and discharges at max rate
//     during the event to clip grid import.
//
// Returns a plain object with per-strategy metrics and deltas vs baseline.
export function computeResilienceComparison(dataset, scenarioId) {
  const scenario = getResilienceScenario(scenarioId);

  // Strategy 1: Baseline Unshifted Load (naive schedule, greedy battery).
  const baselineResult = evaluateBaseline(dataset);
  const baselineMetrics = computeEventMetrics(baselineResult.rows, scenario, dataset);

  // Strategy 2: WattWindow Shifted Load (optimizer on normal tariff).
  const shiftedResult = optimize(dataset);
  const shiftedMetrics = computeEventMetrics(shiftedResult.rows, scenario, dataset);

  // Strategy 3: Shifted + Battery Reserve (demand-response discharge).
  const reserveRows = solveReserveFlows(shiftedResult.placements, dataset, scenario);
  const reserveMetrics = computeEventMetrics(reserveRows, scenario, dataset);

  // Attach per-hour rows for charting (with event flags and cap applied).
  function annotateRows(rows) {
    return rows.map((r) => {
      const inEvent = r.hour >= scenario.startHour && r.hour < scenario.endHour;
      let servedImportKW = r.gridImportKW;
      let unservedKW = 0;
      if (inEvent && scenario.gridCapKW !== null && servedImportKW > scenario.gridCapKW) {
        unservedKW = servedImportKW - scenario.gridCapKW;
        servedImportKW = scenario.gridCapKW;
      }
      return {
        hour: r.hour,
        gridImportKW: servedImportKW,
        gridExportKW: r.gridExportKW,
        batteryDischargeKW: r.batteryDischargeKW || 0,
        batterySocPct: r.batterySocPct,
        totalLoadKW: r.totalLoadKW,
        unservedKW,
        inEvent,
      };
    });
  }

  // Deltas vs baseline (positive = improvement)
  const shiftedVsBaseline = {
    peakKWClip: baselineMetrics.peakImportKW - shiftedMetrics.peakImportKW,
    kWhShed: baselineMetrics.eventImportKWh - shiftedMetrics.eventImportKWh,
    billSurgeAvoidedUSD: baselineMetrics.eventCostUSD - shiftedMetrics.eventCostUSD,
    co2AvoidedKG: baselineMetrics.eventCarbonKG - shiftedMetrics.eventCarbonKG,
  };

  const reserveVsBaseline = {
    peakKWClip: baselineMetrics.peakImportKW - reserveMetrics.peakImportKW,
    kWhShed: baselineMetrics.eventImportKWh - reserveMetrics.eventImportKWh,
    billSurgeAvoidedUSD: baselineMetrics.eventCostUSD - reserveMetrics.eventCostUSD,
    co2AvoidedKG: baselineMetrics.eventCarbonKG - reserveMetrics.eventCarbonKG,
  };

  const reserveVsShifted = {
    peakKWClip: shiftedMetrics.peakImportKW - reserveMetrics.peakImportKW,
    kWhShed: shiftedMetrics.eventImportKWh - reserveMetrics.eventImportKWh,
    billSurgeAvoidedUSD: shiftedMetrics.eventCostUSD - reserveMetrics.eventCostUSD,
    co2AvoidedKG: shiftedMetrics.eventCarbonKG - reserveMetrics.eventCarbonKG,
  };

  return {
    scenario: {
      id: scenario.id,
      name: scenario.name,
      shortLabel: scenario.shortLabel,
      description: scenario.description,
      startHour: scenario.startHour,
      endHour: scenario.endHour,
      windowLabel: formatHour(scenario.startHour) + ' to ' + formatHour(scenario.endHour),
      surgePriceUSDPerKWh: scenario.surgePriceUSDPerKWh,
      surgeCarbonKGPerKWh: scenario.surgeCarbonKGPerKWh,
      gridCapKW: scenario.gridCapKW,
    },
    strategies: {
      baseline: {
        id: 'baseline',
        label: 'Baseline Unshifted Load',
        ...baselineMetrics,
        rows: annotateRows(baselineResult.rows),
      },
      shifted: {
        id: 'shifted',
        label: 'WattWindow Shifted Load',
        ...shiftedMetrics,
        rows: annotateRows(shiftedResult.rows),
      },
      reserve: {
        id: 'reserve',
        label: 'Shifted + Battery Reserve',
        ...reserveMetrics,
        rows: annotateRows(reserveRows),
      },
    },
    deltas: {
      shiftedVsBaseline,
      reserveVsBaseline,
      reserveVsShifted,
    },
    disclosure:
      'Modeled grid events are deterministic planning scenarios, not predictions. ' +
      'Surge pricing and carbon intensity are illustrative emergency values. ' +
      'Actual utility events vary.',
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers (pure, unit-testable)
// ---------------------------------------------------------------------------

function formatHour(h) {
  return String(((h % 24) + 24) % 24).padStart(2, '0') + ':00';
}

// Format a delta value for display. Delta convention: positive means the
// strategy is BETTER than baseline (reduction), negative means WORSE (increase).
// Display: reduction shown as -X.XX, increase as +X.XX, zero as 0.00.
// Currency: -$X.XX / +$X.XX / $0.00. Never --X or $-X.
function formatDelta(value, unit, opts = {}) {
  const { currency = false } = opts;
  const abs = Math.abs(value);
  const suffix = unit ? ' ' + unit : '';
  if (abs < 0.005) {
    return currency ? '$0.00' : '0.00' + suffix;
  }
  const formatted = abs.toFixed(2);
  if (currency) {
    return value > 0 ? '-$' + formatted : '+$' + formatted;
  }
  return value > 0 ? '-' + formatted + suffix : '+' + formatted + suffix;
}

// Return the CSS class for a delta cell based on its sign.
// Positive delta (reduction vs baseline) = good, negative (increase) = warn.
function deltaClassFor(value) {
  if (value > 0.005) return 'resilience-delta-good';
  if (value < -0.005) return 'resilience-delta-warn';
  return 'resilience-delta-neutral';
}

// Build a compact 1-line resilience summary for the print shift card.
// Returns a single display-ready string, or null if the result is missing.
// Negative deltas (strategy worse than baseline) read honestly as "adds".
export function buildResiliencePrintLine(comparison) {
  if (!comparison) return null;
  const s = comparison.scenario;
  const d = comparison.deltas.reserveVsBaseline;

  function phrase(value, unit, goodVerb, badVerb, opts = {}) {
    const { currency = false } = opts;
    const abs = Math.abs(value);
    if (abs < 0.005) return 'no ' + (unit || 'cost') + ' change';
    const formatted = currency
      ? '$' + abs.toFixed(2)
      : abs.toFixed(2) + (unit ? ' ' + unit : '');
    return (value > 0 ? goodVerb : badVerb) + ' ' + formatted;
  }

  const peakPhrase = phrase(d.peakKWClip, 'kW', 'clips peak', 'adds peak');
  const kWhPhrase = phrase(d.kWhShed, 'kWh', 'sheds', 'adds');
  const costPhrase = phrase(d.billSurgeAvoidedUSD, '', 'avoids', 'adds', { currency: true });
  const carbonPhrase = phrase(d.co2AvoidedKG, 'kg CO2', 'avoids', 'adds');

  return (
    'Grid event ' + s.name + ' (' + s.windowLabel + '): battery reserve ' +
    peakPhrase + ', ' + kWhPhrase + ', ' + costPhrase + ' and ' +
    carbonPhrase + ' vs baseline.'
  );
}

// Build display-ready summary rows for the comparison table.
// Each delta cell carries its own CSS class reflecting its sign direction.
export function buildResilienceSummaryRows(comparison) {
  const { strategies, deltas } = comparison;
  function rowFor(strategy, delta) {
    const row = {
      id: strategy.id,
      label: strategy.label,
      peakKWLabel: strategy.peakImportKW.toFixed(2) + ' kW',
      eventKWhLabel: strategy.eventImportKWh.toFixed(2) + ' kWh',
      eventCostLabel: '$' + strategy.eventCostUSD.toFixed(2),
      eventCarbonLabel: strategy.eventCarbonKG.toFixed(2) + ' kg',
      unservedLabel: strategy.unservedKWh > 1e-9
        ? strategy.unservedKWh.toFixed(2) + ' kWh'
        : 'none',
    };
    if (delta) {
      row.deltaPeakLabel = formatDelta(delta.peakKWClip, 'kW');
      row.deltaKWhLabel = formatDelta(delta.kWhShed, 'kWh');
      row.deltaCostLabel = formatDelta(delta.billSurgeAvoidedUSD, '', { currency: true });
      row.deltaCarbonLabel = formatDelta(delta.co2AvoidedKG, 'kg');
      row.deltaClasses = {
        peak: deltaClassFor(delta.peakKWClip),
        kWh: deltaClassFor(delta.kWhShed),
        cost: deltaClassFor(delta.billSurgeAvoidedUSD),
        carbon: deltaClassFor(delta.co2AvoidedKG),
      };
    }
    return row;
  }
  return [
    rowFor(strategies.baseline, null),
    rowFor(strategies.shifted, deltas.shiftedVsBaseline),
    rowFor(strategies.reserve, deltas.reserveVsBaseline),
  ];
}
