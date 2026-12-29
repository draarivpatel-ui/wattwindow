// WattWindow constraint validation.
// Pure functions: given a schedule + dataset, return violation list.

import { HOURS, BATTERY, hourIndex } from './presets.js';

export const TOLERANCE = 1e-6;

// Check hourly energy balance: solar + discharge + import == load + charge + export
export function checkEnergyBalance(hourRow) {
  const lhs = hourRow.solarKW + hourRow.batteryDischargeKW + hourRow.gridImportKW;
  const rhs = hourRow.totalLoadKW + hourRow.batteryChargeKW + hourRow.gridExportKW;
  return Math.abs(lhs - rhs) <= TOLERANCE;
}

// Validate a full 24-hour schedule against all constraints.
// schedule: array of 24 hour-rows, each:
// { hour, solarKW, gridImportKW, gridExportKW, batteryChargeKW, batteryDischargeKW,
//   batterySocPct, evKW, dishwasherKW, laundryKW, poolPumpKW, waterHeaterKW,
//   baseLoadKW, totalLoadKW }
// dataset: from buildDataset()
// Returns array of violation strings. Empty array == fully valid.
export function validateSchedule(schedule, dataset) {
  const violations = [];
  const bat = dataset.battery || BATTERY;

  for (let h = 0; h < HOURS; h++) {
    const row = schedule[h];
    if (!row) {
      violations.push(`hour ${h}: missing row`);
      continue;
    }

    // Energy balance
    if (!checkEnergyBalance(row)) {
      const lhs = row.solarKW + row.batteryDischargeKW + row.gridImportKW;
      const rhs = row.totalLoadKW + row.batteryChargeKW + row.gridExportKW;
      violations.push(`hour ${h}: energy balance off by ${(lhs - rhs).toExponential(3)} kW`);
    }

    // Battery SoC bounds
    if (row.batterySocPct < -TOLERANCE || row.batterySocPct > 100 + TOLERANCE) {
      violations.push(`hour ${h}: battery SoC ${row.batterySocPct.toFixed(2)}% out of [0,100]`);
    }

    // No simultaneous charge & discharge
    if (row.batteryChargeKW > TOLERANCE && row.batteryDischargeKW > TOLERANCE) {
      violations.push(`hour ${h}: simultaneous battery charge (${row.batteryChargeKW.toFixed(3)} kW) and discharge (${row.batteryDischargeKW.toFixed(3)} kW)`);
    }

    // Battery power caps
    if (row.batteryChargeKW > bat.maxChargeKW + TOLERANCE) {
      violations.push(`hour ${h}: battery charge ${row.batteryChargeKW.toFixed(3)} kW exceeds ${bat.maxChargeKW} kW cap`);
    }
    if (row.batteryDischargeKW > bat.maxDischargeKW + TOLERANCE) {
      violations.push(`hour ${h}: battery discharge ${row.batteryDischargeKW.toFixed(3)} kW exceeds ${bat.maxDischargeKW} kW cap`);
    }

    // No grid arbitrage: export cannot exceed solar + discharge
    const maxExport = row.solarKW + row.batteryDischargeKW;
    if (row.gridExportKW > maxExport + TOLERANCE) {
      violations.push(`hour ${h}: grid export ${row.gridExportKW.toFixed(3)} kW exceeds solar+discharge ${maxExport.toFixed(3)} kW (arbitrage)`);
    }

    // Non-negative imports/exports
    if (row.gridImportKW < -TOLERANCE) violations.push(`hour ${h}: negative import`);
    if (row.gridExportKW < -TOLERANCE) violations.push(`hour ${h}: negative export`);
  }

  // SoC trajectory consistency: soc_h must equal soc_{h-1} + charge_h * etaC
  // - discharge_h / etaD (clamped to [0, cap]), starting from initialSoc.
  // Tolerance 1e-3 kWh to allow for floating-point accumulation.
  // Skipped when capacity is zero: SoC percentage is defined as 0 and the
  // trajectory check would divide by zero.
  {
    const cap = bat.capacityKWh;
    if (cap > 0) {
      const etaC = bat.etaC;
      const etaD = bat.etaD;
      let expectedSocKWh = (bat.initialSocPct / 100) * cap;
      for (let h = 0; h < HOURS; h++) {
        const row = schedule[h];
        if (!row) continue;
        expectedSocKWh += row.batteryChargeKW * etaC - row.batteryDischargeKW / etaD;
        expectedSocKWh = Math.max(0, Math.min(cap, expectedSocKWh));
        const actualSocKWh = (row.batterySocPct / 100) * cap;
        if (Math.abs(actualSocKWh - expectedSocKWh) > 1e-3) {
          violations.push(
            `hour ${h}: SoC trajectory mismatch: expected ${((expectedSocKWh / cap) * 100).toFixed(2)}%, got ${row.batterySocPct.toFixed(2)}%`
          );
        }
      }
    }
  }

  // Appliance window checks
  for (const app of dataset.appliances) {
    const key = app.id + 'KW';
    const camelKey = app.id.replace(/_([a-z])/g, (_, c) => c.toUpperCase()) + 'KW';
    const powerKey = camelKey in schedule[0] ? camelKey : key;

    if (app.type === 'block') {
      // Find contiguous blocks of non-zero power
      let inBlock = false;
      let blockStart = -1;
      let blockHours = 0;
      let anyPlacement = false;
      for (let h = 0; h <= HOURS; h++) {
        const val = h < HOURS ? (schedule[h][powerKey] || 0) : 0;
        if (val > TOLERANCE && !inBlock) {
          inBlock = true;
          blockStart = h;
          blockHours = 1;
          anyPlacement = true;
        } else if (val > TOLERANCE && inBlock) {
          blockHours++;
        } else if (val <= TOLERANCE && inBlock) {
          inBlock = false;
          // Check this block fits in some window
          const fits = app.windows.some(([ws, we]) => blockStart >= ws && blockStart + blockHours <= we);
          if (!fits) {
            violations.push(`${app.name}: block at hour ${blockStart} (${blockHours}h) outside allowed windows ${JSON.stringify(app.windows)}`);
          }
          if (blockHours !== app.durationHours) {
            violations.push(`${app.name}: block length ${blockHours}h != required ${app.durationHours}h`);
          }
        }
      }
      // Unschedulable appliance disclosure: a block appliance with an
      // all-zero placement is silent in the per-block checks above (there is
      // no block to inspect). Surface it explicitly so the engine's violations
      // array never implies an unscheduled appliance ran. This matches the
      // disclosure already present in the sensitivity panel, Pareto view, and
      // print summary.
      if (!anyPlacement) {
        violations.push(`${app.name}: left unscheduled by the optimizer (no valid window slot after higher-priority blocks were placed)`);
      }
    } else if (app.type === 'splittable') {
      // EV: check per-hour cap and total energy by deadline.
      // Windows use half-open [start, end) semantics throughout.
      for (let h = 0; h < HOURS; h++) {
        const val = schedule[h][powerKey] || 0;
        if (val > app.maxKW + TOLERANCE) {
          violations.push(`${app.name}: hour ${h} power ${val.toFixed(3)} kW exceeds ${app.maxKW} kW cap`);
        }
        // Check hour is within allowed window (wrap-around aware, half-open).
        // [17, 31) means hours 17..23 and 0..6; hour 7 is EXCLUDED.
        const inWindow = app.windows.some(([ws, we]) => {
          if (we > 24) {
            return h >= ws || h < we - 24;
          }
          return h >= ws && h < we;
        });
        if (val > TOLERANCE && !inWindow) {
          violations.push(`${app.name}: charging at hour ${h} outside allowed window`);
        }
      }
      const target = dataset.evTargetKWh !== undefined ? dataset.evTargetKWh : app.energyKWh;
      // Energy delivered by deadline hour (07:00 = hour index 7, exclusive).
      // Half-open [17, 31) window: hours 17..23 and 0..6 count; hour 7 does not.
      let byDeadline = 0;
      for (let h = 0; h < HOURS; h++) {
        const hi = hourIndex(h);
        if (hi >= 17 || hi < 7) {
          byDeadline += schedule[h][powerKey] || 0;
        }
      }
      if (byDeadline < target - TOLERANCE) {
        violations.push(`${app.name}: only ${byDeadline.toFixed(2)} kWh by 07:00, need ${target} kWh`);
      }
    }
  }

  return violations;
}

// Quick check: is a specific appliance placement valid?
export function isPlacementValid(app, startHour, dataset) {
  if (app.type === 'block') {
    const end = startHour + app.durationHours;
    return app.windows.some(([ws, we]) => startHour >= ws && end <= we);
  }
  return true; // splittable handled separately
}

// Returns a human-readable reason string for an invalid placement, or null if valid.
export function placementViolationReason(app, startHour, dataset) {
  if (app.type === 'block') {
    const end = startHour + app.durationHours;
    const fits = app.windows.some(([ws, we]) => startHour >= ws && end <= we);
    if (!fits) {
      const winStr = app.windows.map(([ws, we]) => `${String(ws).padStart(2, '0')}:00-${String(we).padStart(2, '0')}:00`).join(' or ');
      return `outside window ${winStr}`;
    }
  }
  return null;
}
