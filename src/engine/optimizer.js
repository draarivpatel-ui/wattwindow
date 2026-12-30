// WattWindow deterministic whole-home energy optimizer.
// Zero randomness. Same input -> byte-identical output, always.

import { HOURS, BATTERY, APPLIANCES, BASE_LOAD_KW, hourIndex, buildDataset } from './presets.js';
import { validateSchedule, TOLERANCE } from './constraints.js';

// ---------------------------------------------------------------------------
// Schedule representation
// ---------------------------------------------------------------------------
// A "placement" assigns each appliance its per-hour power draw.
// placements = { ev: [24 numbers], dishwasher: [24], laundry: [24], pool_pump: [24], water_heater: [24] }
// Then battery/grid flows are solved on top.

function emptyPlacements() {
  const p = {};
  for (const a of APPLIANCES) p[a.id] = new Array(HOURS).fill(0);
  return p;
}

function clonePlacements(p) {
  const out = {};
  for (const k of Object.keys(p)) out[k] = [...p[k]];
  return out;
}

// ---------------------------------------------------------------------------
// Baseline schedule (the "dumb" default the optimizer must beat)
// ---------------------------------------------------------------------------
export function buildBaselinePlacements(dataset) {
  const p = emptyPlacements();
  for (const app of dataset.appliances) {
    if (app.type === 'block') {
      const start = app.baselineStart;
      for (let i = 0; i < app.durationHours; i++) {
        const h = hourIndex(start + i);
        p[app.id][h] = app.powerKW;
      }
    } else if (app.type === 'splittable') {
      // EV baseline: charge at max power starting at baselineStart until target met
      const target = dataset.evTargetKWh;
      let remaining = target;
      let h = app.baselineStart;
      let guard = 0;
      while (remaining > TOLERANCE && guard < 48) {
        const hi = hourIndex(h);
        const draw = Math.min(app.maxKW, remaining);
        p[app.id][hi] += draw;
        remaining -= draw;
        h++;
        guard++;
      }
    }
  }
  return p;
}

// ---------------------------------------------------------------------------
// Solve battery + grid flows for a given appliance placement.
// Returns array of 24 hour-rows with all power flows filled in.
// Strategy (deterministic greedy):
//   1. Solar first serves load. Excess solar charges battery, then exports.
//   2. Battery discharges during high-price hours to offset import.
//   3. Grid import makes up any shortfall; export only from solar/battery.
// Battery charging is excess-solar-only; there is no grid-charging code path.
// ---------------------------------------------------------------------------
export function solveFlows(placements, dataset) {
  const bat = dataset.battery;
  const etaC = bat.etaC;
  const etaD = bat.etaD;
  const cap = bat.capacityKWh;

  // Total load per hour
  const totalLoad = new Array(HOURS).fill(0);
  for (let h = 0; h < HOURS; h++) {
    let load = dataset.baseLoadKW;
    for (const app of dataset.appliances) {
      load += placements[app.id][h] || 0;
    }
    totalLoad[h] = load;
  }

  // Effective price per hour including carbon weight
  const lambda = dataset.lambda || 0;
  const effPrice = new Array(HOURS);
  for (let h = 0; h < HOURS; h++) {
    effPrice[h] = dataset.tariff[h] + lambda * dataset.carbon[h];
  }

  const rows = [];
  let socKWh = (bat.initialSocPct / 100) * cap;

  // Pass 1: solar allocation + battery discharge during peak + grid import
  // We process hours in order, making greedy decisions.
  const chargeCmd = new Array(HOURS).fill(0);
  const dischargeCmd = new Array(HOURS).fill(0);

  // Step A: charge battery from excess solar
  for (let h = 0; h < HOURS; h++) {
    const solar = dataset.solar[h];
    const load = totalLoad[h];
    const excess = solar - load;
    if (excess > TOLERANCE) {
      const roomKWh = cap - socKWh;
      const maxChargeFromSolar = Math.min(excess, bat.maxChargeKW, roomKWh / etaC);
      if (maxChargeFromSolar > TOLERANCE) {
        chargeCmd[h] = maxChargeFromSolar;
        socKWh += maxChargeFromSolar * etaC;
      }
    }
  }

  // Step B: discharge battery during highest effective-price hours
  // Sort hours by effective price descending, discharge into the top hours
  const hourOrder = [...Array(HOURS).keys()].sort((a, b) => {
    if (Math.abs(effPrice[b] - effPrice[a]) > 1e-12) return effPrice[b] - effPrice[a];
    return a - b; // tie-break: lower hour first
  });

  // Reset SoC tracking for discharge pass (we need to track from start)
  // We'll re-simulate SoC properly below. For now, decide discharge targets.
  // Simple approach: discharge into hours where effPrice is above a threshold,
  // starting from the highest-priced hour, limited by available SoC.
  let availableKWh = socKWh; // after solar charging
  const dischargeTarget = new Array(HOURS).fill(0);
  for (const h of hourOrder) {
    if (availableKWh <= TOLERANCE) break;
    const load = totalLoad[h];
    const solar = dataset.solar[h];
    const netLoad = Math.max(0, load - solar - chargeCmd[h]);
    if (netLoad <= TOLERANCE) continue;
    // Only discharge if this hour's price is above the day's minimum (avoid pointless cycling)
    const minPrice = Math.min(...effPrice);
    if (effPrice[h] <= minPrice + 0.01) continue;
    const maxDischarge = Math.min(netLoad, bat.maxDischargeKW, availableKWh * etaD);
    if (maxDischarge > TOLERANCE) {
      dischargeTarget[h] = maxDischarge;
      availableKWh -= maxDischarge / etaD;
    }
  }

  // Now simulate the full day hour by hour with all commands
  socKWh = (bat.initialSocPct / 100) * cap;
  for (let h = 0; h < HOURS; h++) {
    const solar = dataset.solar[h];
    const load = totalLoad[h];
    let charge = chargeCmd[h];
    let discharge = dischargeTarget[h];

    // Adjust charge/discharge to respect SoC bounds in simulation
    if (charge > 0) {
      const roomKWh = cap - socKWh;
      const maxCharge = Math.min(charge, bat.maxChargeKW, roomKWh / etaC);
      charge = Math.max(0, maxCharge);
    }
    if (discharge > 0) {
      const maxDischarge = Math.min(discharge, bat.maxDischargeKW, socKWh * etaD);
      discharge = Math.max(0, maxDischarge);
    }
    // Never both
    if (charge > TOLERANCE && discharge > TOLERANCE) {
      if (charge >= discharge) discharge = 0;
      else charge = 0;
    }

    socKWh += charge * etaC;
    socKWh -= discharge / etaD;
    socKWh = Math.max(0, Math.min(cap, socKWh));

    // Energy balance: solar + discharge + import = load + charge + export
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
      batterySocPct: cap > 0 ? (socKWh / cap) * 100 : 0,
      evKW: placements.ev[h] || 0,
      dishwasherKW: placements.dishwasher[h] || 0,
      laundryKW: placements.laundry[h] || 0,
      poolPumpKW: placements.pool_pump[h] || 0,
      waterHeaterKW: placements.water_heater[h] || 0,
      baseLoadKW: dataset.baseLoadKW,
      totalLoadKW: load,
      priceUSD: dataset.tariff[h],
      feedInUSD: dataset.feedIn,
      carbonKG: dataset.carbon[h],
    });
  }

  return rows;
}

// ---------------------------------------------------------------------------
// Telemetry computation
// ---------------------------------------------------------------------------
export function computeTelemetry(rows, dataset) {
  let billUSD = 0;
  let carbonKG = 0;
  let totalSolarKWh = 0;
  let solarSelfConsumedKWh = 0;
  let peakImportKW = 0;
  let onPeakImportKWh = 0;

  for (const row of rows) {
    billUSD += row.gridImportKW * row.priceUSD - row.gridExportKW * row.feedInUSD;
    carbonKG += row.gridImportKW * row.carbonKG - row.gridExportKW * row.carbonKG;
    totalSolarKWh += row.solarKW;
    // Solar self-consumed = solar that didn't get exported
    const solarUsed = Math.max(0, row.solarKW - row.gridExportKW);
    solarSelfConsumedKWh += Math.min(solarUsed, row.solarKW);
    // Peak window 16:00-21:00
    if (row.hour >= 16 && row.hour < 21) {
      if (row.gridImportKW > peakImportKW) peakImportKW = row.gridImportKW;
      onPeakImportKWh += row.gridImportKW;
    }
  }

  const solarSelfConsumptionPct = totalSolarKWh > TOLERANCE ? (solarSelfConsumedKWh / totalSolarKWh) * 100 : 0;

  return {
    billUSD,
    carbonKG,
    peakImportKW,
    solarSelfConsumptionPct,
    onPeakImportKWh,
    totalSolarKWh,
    annualizedBillUSD: billUSD * 365,
    annualizedCarbonKG: carbonKG * 365,
  };
}

// ---------------------------------------------------------------------------
// Objective function (for improvement passes)
// ---------------------------------------------------------------------------
export function objectiveValue(rows, dataset) {
  const lambda = dataset.lambda || 0;
  let cost = 0;
  for (const row of rows) {
    cost += row.gridImportKW * row.priceUSD - row.gridExportKW * row.feedInUSD;
    cost += lambda * row.gridImportKW * row.carbonKG;
  }
  return cost;
}

// ---------------------------------------------------------------------------
// Greedy placement of non-splittable blocks
// ---------------------------------------------------------------------------
function placeBlocksGreedy(dataset) {
  const p = emptyPlacements();
  const lambda = dataset.lambda || 0;

  // Effective price per hour
  const effPrice = new Array(HOURS);
  for (let h = 0; h < HOURS; h++) {
    effPrice[h] = dataset.tariff[h] + lambda * dataset.carbon[h];
  }

  // Sort block appliances by priority (fixed order for determinism)
  const blocks = dataset.appliances.filter((a) => a.type === 'block');
  // Fixed priority order: water_heater, pool_pump, laundry, dishwasher
  const priorityOrder = ['water_heater', 'pool_pump', 'laundry', 'dishwasher'];
  blocks.sort((a, b) => priorityOrder.indexOf(a.id) - priorityOrder.indexOf(b.id));

  for (const app of blocks) {
    let bestStart = -1;
    let bestCost = Infinity;

    for (const [ws, we] of app.windows) {
      for (let start = ws; start + app.durationHours <= we; start++) {
        // Check no overlap with already-placed blocks
        let overlap = false;
        for (let i = 0; i < app.durationHours; i++) {
          const h = hourIndex(start + i);
          for (const other of dataset.appliances) {
            if (other.id === app.id) continue;
            if (other.type === 'block' && p[other.id][h] > TOLERANCE) {
              overlap = true;
              break;
            }
          }
          if (overlap) break;
        }
        if (overlap) continue;

        // Cost = sum of effective price over the block hours
        let cost = 0;
        for (let i = 0; i < app.durationHours; i++) {
          cost += effPrice[hourIndex(start + i)];
        }
        if (cost < bestCost - 1e-12) {
          bestCost = cost;
          bestStart = start;
        } else if (Math.abs(cost - bestCost) <= 1e-12 && start < bestStart) {
          bestStart = start; // tie-break: earliest start
        }
      }
    }

    if (bestStart >= 0) {
      for (let i = 0; i < app.durationHours; i++) {
        p[app.id][hourIndex(bestStart + i)] = app.powerKW;
      }
    }
  }

  return p;
}

// ---------------------------------------------------------------------------
// EV splittable allocation: charge in cheapest allowed hours
// ---------------------------------------------------------------------------
function allocateEV(p, dataset) {
  const ev = dataset.appliances.find((a) => a.id === 'ev');
  const target = dataset.evTargetKWh;
  const lambda = dataset.lambda || 0;

  const effPrice = new Array(HOURS);
  for (let h = 0; h < HOURS; h++) {
    effPrice[h] = dataset.tariff[h] + lambda * dataset.carbon[h];
  }

  // Allowed hours for EV. Windows use half-open [start, end) semantics.
  // Wrap-around window [17, 31) means hours 17..23 and 0..6 (hour 7 excluded).
  const allowedHours = [];
  for (const [ws, we] of ev.windows) {
    if (we > 24) {
      for (let h = ws; h < 24; h++) allowedHours.push(h);
      for (let h = 0; h < we - 24; h++) allowedHours.push(h);
    } else {
      for (let h = ws; h < we; h++) allowedHours.push(h);
    }
  }

  // Sort allowed hours by effective price ascending
  allowedHours.sort((a, b) => {
    if (Math.abs(effPrice[a] - effPrice[b]) > 1e-12) return effPrice[a] - effPrice[b];
    return a - b;
  });

  let remaining = target;
  for (const h of allowedHours) {
    if (remaining <= TOLERANCE) break;
    const draw = Math.min(ev.maxKW, remaining);
    p.ev[h] = draw;
    remaining -= draw;
  }
}

// ---------------------------------------------------------------------------
// Deterministic improvement passes
// ---------------------------------------------------------------------------
function improvementPasses(placements, dataset, maxPasses = 500) {
  let current = clonePlacements(placements);
  let currentRows = solveFlows(current, dataset);
  let currentObj = objectiveValue(currentRows, dataset);

  const blocks = dataset.appliances.filter((a) => a.type === 'block');

  for (let pass = 0; pass < maxPasses; pass++) {
    let improved = false;

    for (const app of blocks) {
      // Find current start of this block
      let curStart = -1;
      for (let h = 0; h < HOURS; h++) {
        if (current[app.id][h] > TOLERANCE) {
          curStart = h;
          break;
        }
      }
      if (curStart < 0) continue;

      // Try every other valid start position
      for (const [ws, we] of app.windows) {
        for (let start = ws; start + app.durationHours <= we; start++) {
          if (start === curStart) continue;

          // Build candidate
          const candidate = clonePlacements(current);
          // Clear old position
          for (let i = 0; i < app.durationHours; i++) {
            candidate[app.id][hourIndex(curStart + i)] = 0;
          }
          // Check overlap at new position
          let overlap = false;
          for (let i = 0; i < app.durationHours; i++) {
            const h = hourIndex(start + i);
            for (const other of dataset.appliances) {
              if (other.id === app.id) continue;
              if (other.type === 'block' && candidate[other.id][h] > TOLERANCE) {
                overlap = true;
                break;
              }
            }
            if (overlap) break;
          }
          if (overlap) continue;

          // Set new position
          for (let i = 0; i < app.durationHours; i++) {
            candidate[app.id][hourIndex(start + i)] = app.powerKW;
          }

          const candRows = solveFlows(candidate, dataset);
          const candObj = objectiveValue(candRows, dataset);

          if (candObj < currentObj - 1e-9) {
            current = candidate;
            currentRows = candRows;
            currentObj = candObj;
            improved = true;
            break;
          }
        }
        if (improved) break;
      }
      if (improved) break;
    }

    if (!improved) break;
  }

  return { placements: current, rows: currentRows };
}

// ---------------------------------------------------------------------------
// Main optimizer entry point
// ---------------------------------------------------------------------------
export function optimize(dataset) {
  // Step 1: greedy block placement
  const placements = placeBlocksGreedy(dataset);

  // Step 2: EV allocation
  allocateEV(placements, dataset);

  // Step 3: improvement passes (returns post-improvement placements AND rows)
  const { placements: improvedPlacements, rows } = improvementPasses(placements, dataset, 500);

  // Step 4: validate
  const violations = validateSchedule(rows, dataset);

  const telemetry = computeTelemetry(rows, dataset);

  return {
    rows,
    placements: improvedPlacements,
    telemetry,
    violations,
    objective: objectiveValue(rows, dataset),
  };
}

// ---------------------------------------------------------------------------
// Baseline evaluation (for comparison)
// ---------------------------------------------------------------------------
export function evaluateBaseline(dataset) {
  const placements = buildBaselinePlacements(dataset);
  const rows = solveFlows(placements, dataset);
  const telemetry = computeTelemetry(rows, dataset);
  return {
    rows,
    placements,
    telemetry,
    objective: objectiveValue(rows, dataset),
  };
}

// ---------------------------------------------------------------------------
// On-peak kWh shifted: headline comparison metric.
// onPeakKWhShifted = max(0, baseline.onPeakImportKWh - optimized.onPeakImportKWh)
// ---------------------------------------------------------------------------
export function computeOnPeakKWhShifted(baselineTelemetry, optimizedTelemetry) {
  return Math.max(0, baselineTelemetry.onPeakImportKWh - optimizedTelemetry.onPeakImportKWh);
}

// ---------------------------------------------------------------------------
// Full comparison: baseline vs optimized
// ---------------------------------------------------------------------------
export function compare(dataset) {
  const baseline = evaluateBaseline(dataset);
  const optimized = optimize(dataset);
  const onPeakKWhShifted = computeOnPeakKWhShifted(baseline.telemetry, optimized.telemetry);
  return { baseline, optimized, dataset, onPeakKWhShifted };
}

// ---------------------------------------------------------------------------
// Forecast-vs-Oracle evaluation (honest ML assessment on ACTUALS)
// ---------------------------------------------------------------------------

// Evaluate an ML-forecast-planned schedule against realized actuals.
// This is the honest comparison: the ML model plans using only its forecast,
// then the resulting schedule is evaluated against what actually happened.
//
// Process:
// 1. Build forecastDataset (solar/carbon replaced by ML forecast) for PLANNING only
// 2. optimize(forecastDataset) -> mlPlan.placements (the schedule the ML would choose)
// 3. solveFlows(mlPlan.placements, actualDataset) -> realized flows on ACTUALS
// 4. optimize(actualDataset) -> oracle (perfect foresight baseline)
//
// Returns { oracle, mlPlanned, mlRealized, forecastDataset } where:
// - oracle: optimize() result on actualDataset (perfect foresight)
// - mlPlanned: optimize() result on forecastDataset (what ML thought would happen)
// - mlRealized: mlPlan.placements evaluated on actualDataset (what really happened)
// - forecastDataset: the forecast dataset used for planning
export function evaluateForecastVsOracle(actualDataset, mlForecast) {
  // Build forecast dataset for PLANNING only.
  // Solar and carbon are replaced by the ML forecast; everything else
  // (tariff, appliances, battery, EV target) stays identical to actuals.
  const forecastDataset = {
    ...actualDataset,
    solar: [...mlForecast.solarForecast],
    carbon: [...mlForecast.carbonForecast],
  };

  // Plan on the forecast (this is what the ML-driven scheduler would do)
  const mlPlanned = optimize(forecastDataset);

  // Evaluate the ML-planned placements against REALIZED ACTUALS.
  // The placements are fixed; only the flows (battery/grid) are re-solved
  // using actual solar and carbon.
  const mlRealizedRows = solveFlows(mlPlanned.placements, actualDataset);
  const mlRealizedViolations = validateSchedule(mlRealizedRows, actualDataset);
  const mlRealizedTelemetry = computeTelemetry(mlRealizedRows, actualDataset);
  const mlRealized = {
    rows: mlRealizedRows,
    placements: mlPlanned.placements,
    telemetry: mlRealizedTelemetry,
    violations: mlRealizedViolations,
    objective: objectiveValue(mlRealizedRows, actualDataset),
  };

  // Oracle: perfect foresight (plan AND evaluate on actuals)
  const oracle = optimize(actualDataset);

  return { oracle, mlPlanned, mlRealized, forecastDataset };
}
