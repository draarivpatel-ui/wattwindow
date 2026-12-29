// WattWindow Grid Shock Comparator engine.
// Runs the real deterministic optimizer against three grid shocks, side by
// side with the normal day, for whatever household day is active:
//   1. Normal Day       (no shock)
//   2. Grid Flex Alert  (16:00-20:00 import price doubled)
//   3. Heavy Cloud      (every solar hour cut by 60 percent)
//   4. Evening Outage   (17:00-21:00 grid down, home islanded on the battery)
//
// Each event compares three households under the SAME event:
//   naive: the app's baseline evening routine, unchanged by the event
//   keep:  the plan the user has now, left unchanged
//   replan: optimize() re-run with the event known in advance
//
// This differs from resilience.js, where the event is a surprise and the
// schedule is never re-planned.
//
// Schedules are always read from result.rows. optimize() also returns a
// placements object, but that is the greedy start point from before the
// improvement passes, so it can differ from the schedule in rows.
//
// All events are deterministic what-if scenarios, not predictions.
// Pure functions: no DOM, no state, no randomness, inputs never mutated.

import { HOURS, hourIndex } from './presets.js';
import { optimize, evaluateBaseline, solveFlows, computeTelemetry } from './optimizer.js';
import { scheduleHash } from './export.js';

const EPS = 1e-9;

// The app's on-peak window, used on every card so the cards are comparable.
export const PEAK_START = 16;
export const PEAK_END = 21; // exclusive

export const SHOCK_EVENTS = Object.freeze([
  Object.freeze({
    id: 'normal',
    name: 'Normal Day',
    summary: 'No shock. Your active scenario and tariff.',
    startHour: null,
    endHour: null,
  }),
  Object.freeze({
    id: 'flex_alert',
    name: 'Grid Flex Alert',
    summary: 'Grid price doubles from 16:00 to 20:00.',
    startHour: 16,
    endHour: 20,
    priceMultiplier: 2,
  }),
  Object.freeze({
    id: 'heavy_cloud',
    name: 'Heavy Cloud Cover',
    summary: 'Rooftop solar drops 60% all day.',
    startHour: null,
    endHour: null,
    solarMultiplier: 0.4,
  }),
  Object.freeze({
    id: 'evening_outage',
    name: 'Evening Grid Outage',
    summary: 'Grid is down from 17:00 to 21:00. Battery and solar only.',
    startHour: 17,
    endHour: 21,
    gridDown: true,
  }),
]);

export const SHOCK_ORDER = Object.freeze(SHOCK_EVENTS.map((e) => e.id));
export const DEFAULT_SHOCK = 'evening_outage';

// Planning-only price for blackout hours. It makes the optimizer hold battery
// for those hours first. It is never used to compute a reported bill.
export const OUTAGE_PLANNING_PRICE = 100;

// What-if loads (kW) for the "how long would the battery last" readout, shown
// next to the app's own always-on base load.
export const WHAT_IF_LOADS_KW = Object.freeze([1.5, 3.0]);

export function getShockEvent(id) {
  const e = SHOCK_EVENTS.find((s) => s.id === id);
  if (!e) throw new Error('Unknown shock event: ' + id);
  return e;
}

function inWindow(event, h) {
  return event.startHour !== null && h >= event.startHour && h < event.endHour;
}

function sum(values) {
  let total = 0;
  for (const v of values) total += v;
  return total;
}

// Row field name for an appliance id: pool_pump -> poolPumpKW.
function rowKey(appId) {
  return appId.replace(/_([a-z])/g, (_, c) => c.toUpperCase()) + 'KW';
}

export function placementsFromRows(rows, dataset) {
  const out = {};
  for (const app of dataset.appliances) out[app.id] = rows.map((r) => r[rowKey(app.id)] || 0);
  return out;
}

// ---------------------------------------------------------------------------
// Event datasets
// ---------------------------------------------------------------------------

// What really happens on the day: real prices, real solar.
export function buildEventDataset(dataset, eventId) {
  const event = getShockEvent(eventId);
  return {
    ...dataset,
    tariff: dataset.tariff.map((p, h) =>
      event.priceMultiplier && inWindow(event, h) ? p * event.priceMultiplier : p
    ),
    solar: dataset.solar.map((s) => (event.solarMultiplier !== undefined ? s * event.solarMultiplier : s)),
    carbon: [...dataset.carbon],
  };
}

// Remove [start, end) from half-open appliance windows.
function cutWindows(windows, start, end) {
  const out = [];
  for (const [ws, we] of windows) {
    if (we <= start || ws >= end) {
      out.push([ws, we]);
      continue;
    }
    if (ws < start) out.push([ws, start]);
    if (we > end) out.push([end, we]);
  }
  return out;
}

// What the optimizer is told. Only the outage differs from the event dataset:
// flexible loads may not run in the dark hours, and those hours are priced so
// high that the battery is reserved for them.
export function buildPlanningDataset(dataset, eventId) {
  const event = getShockEvent(eventId);
  const ds = buildEventDataset(dataset, eventId);
  if (!event.gridDown) return ds;
  return {
    ...ds,
    tariff: ds.tariff.map((p, h) => (inWindow(event, h) ? OUTAGE_PLANNING_PRICE : p)),
    appliances: ds.appliances.map((a) => ({
      ...a,
      windows: cutWindows(a.windows, event.startHour, event.endHour),
    })),
  };
}

// ---------------------------------------------------------------------------
// Battery islanding
// ---------------------------------------------------------------------------
// Runs one islanded hour. Always-on (critical) load is served first, then
// flexible load. If the battery runs dry part way through the hour, the hour
// splits at that moment. Returns served energy and the new battery state.
function islandHour(socKWh, criticalKW, flexKW, solarKW, bat) {
  const load = criticalKW + flexKW;
  const powerFromBattery = Math.min(Math.max(0, load - solarKW), bat.maxDischargeKW);
  const usable = socKWh * bat.etaD;
  let fraction = powerFromBattery > EPS ? Math.min(1, usable / powerFromBattery) : 1;
  if (fraction > 1 - 1e-9) fraction = 1;

  const powered = Math.min(load, solarKW + powerFromBattery);
  const solarOnly = Math.min(load, solarKW);
  const servedKWh = powered * fraction + solarOnly * (1 - fraction);
  const criticalServedKWh =
    Math.min(criticalKW, powered) * fraction + Math.min(criticalKW, solarOnly) * (1 - fraction);
  const dischargeKWh = powerFromBattery * fraction;

  // Spare solar charges the battery. With the grid down the rest is curtailed.
  const spare = Math.max(0, solarKW - load);
  const chargeKWh = Math.max(
    0,
    Math.min(spare, bat.maxChargeKW, (bat.capacityKWh - socKWh) / bat.etaC)
  );

  // Time in the hour before critical load first goes short.
  const shortWhilePowered = powered < criticalKW - EPS;
  const shortAfterEmpty = solarOnly < criticalKW - EPS;
  const criticalHours = shortWhilePowered ? 0 : shortAfterEmpty ? fraction : 1;

  return {
    servedKWh,
    criticalServedKWh,
    dischargeKWh,
    chargeKWh,
    curtailedKWh: spare - chargeKWh,
    ranEmpty: fraction < 1,
    fraction,
    criticalHours,
    socKWh: Math.max(
      0,
      Math.min(bat.capacityKWh, socKWh + chargeKWh * bat.etaC - dischargeKWh / bat.etaD)
    ),
  };
}

// How long a constant critical load survives the blackout from a given
// battery charge, with every flexible load off.
export function islandSurvival(socStartKWh, criticalKW, dataset, event) {
  const outageHours = event.endHour - event.startHour;
  let soc = socStartKWh;
  let survivalHours = 0;
  let emptyAt = null;
  for (let h = event.startHour; h < event.endHour; h++) {
    const r = islandHour(soc, criticalKW, 0, dataset.solar[h], dataset.battery);
    soc = r.socKWh;
    if (survivalHours === h - event.startHour) survivalHours += r.criticalHours;
    if (r.ranEmpty && emptyAt === null) emptyAt = h + r.fraction;
  }
  return {
    criticalKW,
    survivalHours,
    outageHours,
    survives: survivalHours >= outageHours - 1e-9,
    emptyAt,
    socEndKWh: soc,
    // Battery-only hours left at this load once the grid is due back.
    hoursLeftAfter: (soc * dataset.battery.etaD) / criticalKW,
  };
}

// Settle a planned day against a real blackout. Hours before the blackout run
// as planned. During it, grid import and export are zero. Blocked appliance
// energy restarts when power returns: the EV in its allowed hours, everything
// else straight away, each up to its rated power. Early-morning restart hours
// wrap within the same 24-hour day, as the rest of the app does.
export function settleOutage(plannedRows, dataset, event) {
  const bat = dataset.battery;
  const rows = plannedRows.map((r) => ({ ...r, unservedKWh: 0, curtailedKWh: 0 }));
  const blocked = {};
  for (const app of dataset.appliances) blocked[app.id] = 0;

  let soc = (bat.initialSocPct / 100) * bat.capacityKWh;
  let socStartKWh = soc;
  let socEndKWh = soc;
  let survivalHours = 0;
  let emptyAt = null;
  let criticalUnservedKWh = 0;

  for (let h = 0; h < HOURS; h++) {
    const row = rows[h];
    if (h < event.startHour) {
      soc = (row.batterySocPct / 100) * bat.capacityKWh;
      continue;
    }
    if (inWindow(event, h)) {
      if (h === event.startHour) socStartKWh = soc;
      const flex = row.totalLoadKW - row.baseLoadKW;
      const r = islandHour(soc, row.baseLoadKW, flex, row.solarKW, bat);
      if (survivalHours === h - event.startHour) survivalHours += r.criticalHours;
      if (r.ranEmpty && emptyAt === null) emptyAt = h + r.fraction;
      soc = r.socKWh;
      socEndKWh = soc;

      const unserved = Math.max(0, row.totalLoadKW - r.servedKWh);
      const criticalShort = Math.max(0, row.baseLoadKW - r.criticalServedKWh);
      const flexShort = Math.max(0, unserved - criticalShort);
      criticalUnservedKWh += criticalShort;
      if (flex > EPS) {
        for (const app of dataset.appliances) {
          blocked[app.id] += flexShort * ((row[rowKey(app.id)] || 0) / flex);
        }
      }
      row.gridImportKW = 0;
      row.gridExportKW = 0;
      row.batteryChargeKW = r.chargeKWh;
      row.batteryDischargeKW = r.dischargeKWh;
      row.unservedKWh = unserved;
      row.curtailedKWh = r.curtailedKWh;
    } else {
      // Power is back: follow the planned battery moves as far as charge allows.
      const charge = Math.min(row.batteryChargeKW, (bat.capacityKWh - soc) / bat.etaC);
      const discharge = Math.min(row.batteryDischargeKW, soc * bat.etaD);
      row.batteryChargeKW = Math.max(0, charge);
      row.batteryDischargeKW = Math.max(0, discharge);
      soc = Math.max(0, Math.min(bat.capacityKWh, soc + row.batteryChargeKW * bat.etaC - row.batteryDischargeKW / bat.etaD));
    }
    row.batterySocPct = (soc / bat.capacityKWh) * 100;
  }

  const blockedKWh = sum(Object.values(blocked));

  // Restart blocked appliance energy once the grid is back.
  let neverDeliveredKWh = 0;
  for (const app of dataset.appliances) {
    let remaining = blocked[app.id];
    const maxKW = app.type === 'splittable' ? app.maxKW : app.powerKW;
    const key = rowKey(app.id);
    for (let i = 0; i < HOURS - (event.endHour - event.startHour) && remaining > EPS; i++) {
      const h = hourIndex(event.endHour + i);
      if (app.type === 'splittable') {
        const allowed = app.windows.some(([ws, we]) => (h >= ws && h < we) || h + HOURS < we);
        if (!allowed) continue;
      }
      const add = Math.min(remaining, Math.max(0, maxKW - rows[h][key]));
      if (add <= EPS) continue;
      rows[h][key] += add;
      rows[h].totalLoadKW += add;
      remaining -= add;
    }
    neverDeliveredKWh += remaining;
  }

  for (const row of rows) {
    if (inWindow(event, row.hour)) continue;
    const net = row.totalLoadKW + row.batteryChargeKW - row.solarKW - row.batteryDischargeKW;
    row.gridImportKW = Math.max(0, net);
    row.gridExportKW = Math.max(0, -net);
  }

  return {
    rows,
    blockedKWh,
    neverDeliveredKWh,
    criticalUnservedKWh,
    survivalHours,
    outageHours: event.endHour - event.startHour,
    survives: survivalHours >= event.endHour - event.startHour - 1e-9,
    emptyAt,
    socStartKWh,
    socEndKWh,
  };
}

// ---------------------------------------------------------------------------
// Metrics for one household under one event
// ---------------------------------------------------------------------------
function measure(plannedRows, eventDataset, event) {
  let rows = plannedRows;
  let outage = null;
  if (event.gridDown) {
    const { rows: settled, ...rest } = settleOutage(plannedRows, eventDataset, event);
    rows = settled;
    outage = rest;
  }
  const t = computeTelemetry(rows, eventDataset);
  return {
    billUSD: t.billUSD,
    carbonKG: t.carbonKG,
    peakGridKWh: t.onPeakImportKWh,
    peakGridKW: t.peakImportKW,
    solarUsedKWh: sum(rows.map((r) => r.solarKW - r.gridExportKW - (r.curtailedKWh || 0))),
    outage,
    rows,
    // The load the household asked for, before any blackout blocked it.
    plannedLoadKW: plannedRows.map((r) => r.totalLoadKW),
  };
}

// Appliances the greedy scheduler could not fit (possible at high carbon
// weights). A plan that skips a load looks cheaper than it is, so this is
// always reported.
function findUnscheduled(placements, dataset) {
  const out = [];
  for (const app of dataset.appliances) {
    const need = app.type === 'splittable' ? dataset.evTargetKWh : app.powerKW * app.durationHours;
    if (sum(placements[app.id]) < need - 1e-6) out.push(app.name);
  }
  return out;
}

function withRealPrices(rows, eventDataset) {
  return rows.map((r) => ({ ...r, priceUSD: eventDataset.tariff[r.hour] }));
}

// ---------------------------------------------------------------------------
// Main entry points
// ---------------------------------------------------------------------------
// currentPlacements: the user's plan right now. Defaults to the normal-day
// optimum. Only read, never changed.
export function computeShockEvent(dataset, eventId, currentPlacements = null) {
  const event = getShockEvent(eventId);
  const eventDataset = buildEventDataset(dataset, eventId);

  const current = currentPlacements || placementsFromRows(optimize(dataset).rows, dataset);

  const naive = measure(evaluateBaseline(eventDataset).rows, eventDataset, event);
  const keep = measure(solveFlows(current, eventDataset), eventDataset, event);

  const planned = optimize(buildPlanningDataset(dataset, eventId));
  const replan = measure(withRealPrices(planned.rows, eventDataset), eventDataset, event);
  const placements = placementsFromRows(planned.rows, dataset);

  const moved = [];
  let movedKWh = 0;
  for (const app of dataset.appliances) {
    const kWh = sum(placements[app.id].map((v, h) => Math.max(0, v - (current[app.id][h] || 0))));
    if (kWh > 1e-6) {
      moved.push(app.name);
      movedKWh += kWh;
    }
  }

  let survivalByLoad = null;
  if (event.gridDown) {
    survivalByLoad = [dataset.baseLoadKW, ...WHAT_IF_LOADS_KW].map((kw) =>
      islandSurvival(replan.outage.socStartKWh, kw, eventDataset, event)
    );
  }

  return {
    id: event.id,
    name: event.name,
    summary: event.summary,
    startHour: event.startHour,
    endHour: event.endHour,
    gridDown: Boolean(event.gridDown),
    naive,
    keep,
    replan,
    placements,
    currentPlacements: Object.fromEntries(dataset.appliances.map((a) => [a.id, [...current[a.id]]])),
    savingsProtectedUSD: naive.billUSD - replan.billUSD,
    peakShavedKWh: naive.peakGridKWh - replan.peakGridKWh,
    peakShavedKW: naive.peakGridKW - replan.peakGridKW,
    carbonDeltaKG: replan.carbonKG - naive.carbonKG,
    replanGainUSD: keep.billUSD - replan.billUSD,
    movedAppliances: moved,
    movedKWh,
    // Load the plan adds (+) or removes (-) each hour, compared with naive.
    loadShiftKW: replan.plannedLoadKW.map((v, h) => v - naive.plannedLoadKW[h]),
    unscheduled: findUnscheduled(placements, dataset),
    survivalByLoad,
    solar: [...eventDataset.solar],
    normalSolar: [...dataset.solar],
    tariff: [...eventDataset.tariff],
    normalTariff: [...dataset.tariff],
    hash: scheduleHash(replan.rows),
  };
}

export function computeShockComparison(dataset, currentPlacements = null) {
  const current = currentPlacements || placementsFromRows(optimize(dataset).rows, dataset);
  return {
    events: SHOCK_ORDER.map((id) => computeShockEvent(dataset, id, current)),
    criticalLoadKW: dataset.baseLoadKW,
    disclosure:
      'These are deterministic what-if scenarios, not predictions. Naive is the unshifted evening routine. ' +
      'Every re-plan assumes you hear about the event before the day starts; the Grid-Event Resilience ' +
      'Simulator covers surprises. Critical load is this app\'s always-on ' + dataset.baseLoadKW.toFixed(1) +
      ' kW base load. In the outage, grid import and export are zero, the battery supplies at most ' +
      dataset.battery.maxDischargeKW + ' kW, and blocked appliance energy is bought back after 21:00 at the ' +
      'normal price, so the naive bill is not flattered by loads that never ran. Plans use the actual solar ' +
      'and carbon data, even when Schedule Source is set to ML Forecast. Each figure is rounded on its own.',
  };
}

// ---------------------------------------------------------------------------
// Display helpers (pure, unit-testable)
// ---------------------------------------------------------------------------

export function formatClock(hour) {
  const minutes = Math.round(hour * 60);
  const h = Math.floor(minutes / 60) % 24;
  return String(h).padStart(2, '0') + ':' + String(minutes % 60).padStart(2, '0');
}

export function formatDuration(hours) {
  const minutes = Math.round(hours * 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h === 0) return m + ' min';
  return m === 0 ? h + ' h' : h + ' h ' + m + ' min';
}

export function formatMoney(value) {
  const abs = Math.abs(value).toFixed(2);
  return (value < 0 && abs !== '0.00' ? '-$' : '$') + abs;
}

export function formatSigned(value, unit) {
  const abs = Math.abs(value).toFixed(2);
  const sign = abs === '0.00' ? '' : value > 0 ? '+' : '-';
  return sign + abs + ' ' + unit;
}

// Run hours as text: [0,0,7.2,7.2,...] -> "02:00-04:00".
export function formatRunHours(perHour) {
  const parts = [];
  let start = -1;
  for (let h = 0; h <= perHour.length; h++) {
    const on = h < perHour.length && perHour[h] > 1e-6;
    if (on && start < 0) start = h;
    if (!on && start >= 0) {
      parts.push(String(start).padStart(2, '0') + ':00-' + String(h).padStart(2, '0') + ':00');
      start = -1;
    }
  }
  return parts.length ? parts.join(', ') : 'not scheduled';
}

// What re-planning did for this event, compared with the plan the user has now.
// Bill and carbon are both named, because at a carbon weight above zero the
// optimizer can trade one for the other.
export function describeReplan(event) {
  if (event.movedAppliances.length === 0) {
    return event.id === 'normal'
      ? 'This is the plan you have now.'
      : 'Nothing needs to move. Your current plan already handles this.';
  }
  const bill = -event.replanGainUSD;
  const carbon = event.replan.carbonKG - event.keep.carbonKG;
  const changes = [];
  if (Math.abs(bill) >= 0.005) changes.push((bill < 0 ? 'saves ' : 'costs ') + formatMoney(Math.abs(bill)) + (bill < 0 ? '' : ' more'));
  if (Math.abs(carbon) >= 0.005) changes.push((carbon < 0 ? 'cuts ' : 'adds ') + Math.abs(carbon).toFixed(2) + ' kg CO2');

  let text = 'Moves ' + event.movedAppliances.join(', ') + '. ';
  if (changes.length === 0) {
    text += 'Same bill and carbon as your current plan.';
  } else {
    text += 'Compared with your current plan, this ' + changes.join(' and ') + '.';
  }
  if (event.gridDown) {
    text += ' Battery at ' + formatClock(event.endHour) + ' is ' + event.replan.outage.socEndKWh.toFixed(2) +
      ' kWh instead of ' + event.keep.outage.socEndKWh.toFixed(2) + ' kWh.';
  } else if (bill > -0.005 && carbon > -0.005 && changes.length > 0) {
    text += ' Your current plan is the better choice here.';
  }
  return text;
}

// Blackout outcome sentence for one household.
export function describeSurvival(outage) {
  if (outage.emptyAt !== null && !outage.survives) {
    return (
      'Battery empty at ' + formatClock(outage.emptyAt) + '. Critical load on for ' +
      formatDuration(outage.survivalHours) + ' of ' + formatDuration(outage.outageHours) + '.'
    );
  }
  return 'Critical load on for all ' + formatDuration(outage.outageHours) + '.';
}
