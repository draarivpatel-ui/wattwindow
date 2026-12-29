// WattWindow export module: CSV generation, FNV-1a hash, JSON report.
// All deterministic. Same input -> byte-identical output.

import { HOURS } from './presets.js';
import { computeOnPeakKWhShifted } from './optimizer.js';
import { sanitizeCSVCell } from './csv.js';

// ---------------------------------------------------------------------------
// FNV-1a 32-bit hash
// ---------------------------------------------------------------------------
export function fnv1a32(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

// ---------------------------------------------------------------------------
// Schedule CSV (19 columns, 24 rows + header)
// ---------------------------------------------------------------------------
export const SCHEDULE_CSV_HEADER =
  'hour,price_usd_per_kwh,feed_in_usd_per_kwh,solar_kw,grid_import_kw,grid_export_kw,battery_charge_kw,battery_discharge_kw,battery_soc_pct,ev_kw,dishwasher_kw,laundry_kw,pool_pump_kw,water_heater_kw,base_load_kw,total_load_kw,grid_carbon_g_per_kwh,hour_cost_usd,hour_carbon_kg';

export function scheduleToCSV(rows) {
  const lines = [SCHEDULE_CSV_HEADER];
  for (const r of rows) {
    const hourCost = r.gridImportKW * r.priceUSD - r.gridExportKW * r.feedInUSD;
    const hourCarbon = r.gridImportKW * r.carbonKG - r.gridExportKW * r.carbonKG;
    lines.push(
      [
        sanitizeCSVCell(r.hour),
        sanitizeCSVCell(r.priceUSD.toFixed(4)),
        sanitizeCSVCell(r.feedInUSD.toFixed(4)),
        sanitizeCSVCell(r.solarKW.toFixed(4)),
        sanitizeCSVCell(r.gridImportKW.toFixed(4)),
        sanitizeCSVCell(r.gridExportKW.toFixed(4)),
        sanitizeCSVCell(r.batteryChargeKW.toFixed(4)),
        sanitizeCSVCell(r.batteryDischargeKW.toFixed(4)),
        sanitizeCSVCell(r.batterySocPct.toFixed(2)),
        sanitizeCSVCell(r.evKW.toFixed(4)),
        sanitizeCSVCell(r.dishwasherKW.toFixed(4)),
        sanitizeCSVCell(r.laundryKW.toFixed(4)),
        sanitizeCSVCell(r.poolPumpKW.toFixed(4)),
        sanitizeCSVCell(r.waterHeaterKW.toFixed(4)),
        sanitizeCSVCell(r.baseLoadKW.toFixed(4)),
        sanitizeCSVCell(r.totalLoadKW.toFixed(4)),
        sanitizeCSVCell((r.carbonKG * 1000).toFixed(1)),
        sanitizeCSVCell(hourCost.toFixed(4)),
        sanitizeCSVCell(hourCarbon.toFixed(4)),
      ].join(',')
    );
  }
  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Summary CSV (6 metric rows + header)
// ---------------------------------------------------------------------------
export const SUMMARY_CSV_HEADER = 'metric,baseline,optimized,delta,delta_pct';

export function summaryToCSV(baselineTelemetry, optimizedTelemetry) {
  const lines = [SUMMARY_CSV_HEADER];

  function row(name, b, o) {
    const delta = o - b;
    const deltaPct = Math.abs(b) > 1e-12 ? (delta / b) * 100 : 0;
    return [
      sanitizeCSVCell(name),
      sanitizeCSVCell(b.toFixed(4)),
      sanitizeCSVCell(o.toFixed(4)),
      sanitizeCSVCell(delta.toFixed(4)),
      sanitizeCSVCell(deltaPct.toFixed(2)),
    ].join(',');
  }

  lines.push(row('bill_usd', baselineTelemetry.billUSD, optimizedTelemetry.billUSD));
  lines.push(row('carbon_kg', baselineTelemetry.carbonKG, optimizedTelemetry.carbonKG));
  lines.push(row('peak_import_kw', baselineTelemetry.peakImportKW, optimizedTelemetry.peakImportKW));
  lines.push(row('solar_self_consumption_pct', baselineTelemetry.solarSelfConsumptionPct, optimizedTelemetry.solarSelfConsumptionPct));
  lines.push(row('on_peak_import_kwh', baselineTelemetry.onPeakImportKWh, optimizedTelemetry.onPeakImportKWh));

  // Headline comparison metric: exact kWh shifted off the 16:00-21:00 peak.
  // Baseline shifts nothing (it is the reference); optimized shifts `shifted` kWh.
  // delta = optimized - baseline = shifted - 0 = shifted (invariant holds).
  const shifted = computeOnPeakKWhShifted(baselineTelemetry, optimizedTelemetry);
  const shiftedPct =
    baselineTelemetry.onPeakImportKWh > 1e-12
      ? (shifted / baselineTelemetry.onPeakImportKWh) * 100
      : 0;
  lines.push(
    [
      sanitizeCSVCell('on_peak_kwh_shifted'),
      sanitizeCSVCell((0).toFixed(4)),
      sanitizeCSVCell(shifted.toFixed(4)),
      sanitizeCSVCell(shifted.toFixed(4)),
      sanitizeCSVCell(shiftedPct.toFixed(2)),
    ].join(',')
  );

  return lines.join('\n') + '\n';
}

// ---------------------------------------------------------------------------
// Full JSON report
// ---------------------------------------------------------------------------
export function buildJSONReport(dataset, baseline, optimized, mlMetrics, hash) {
  return {
    app: 'WattWindow',
    version: '1.0.0',
    generatedBy: 'WattWindow deterministic engine',
    preset: dataset.presetId,
    presetName: dataset.presetName,
    lambda: dataset.lambda,
    reproducibilityHash: hash,
    dataset: {
      tariff: dataset.tariff,
      feedIn: dataset.feedIn,
      solar: dataset.solar,
      carbon: dataset.carbon,
      evTargetKWh: dataset.evTargetKWh,
      battery: dataset.battery,
    },
    baseline: {
      telemetry: baseline.telemetry,
      objective: baseline.objective,
    },
    optimized: {
      telemetry: optimized.telemetry,
      objective: optimized.objective,
      violations: optimized.violations,
    },
    comparison: {
      onPeakKWhShifted: computeOnPeakKWhShifted(baseline.telemetry, optimized.telemetry),
      billSavingsUSD: baseline.telemetry.billUSD - optimized.telemetry.billUSD,
      carbonSavingsKG: baseline.telemetry.carbonKG - optimized.telemetry.carbonKG,
    },
    ml: mlMetrics
      ? {
          solar: {
            r2: mlMetrics.solar.metrics.r2,
            mae: mlMetrics.solar.metrics.mae,
            rmse: mlMetrics.solar.metrics.rmse,
            persistenceR2: mlMetrics.solar.persistenceMetrics.r2,
            persistenceMAE: mlMetrics.solar.persistenceMetrics.mae,
          },
          carbon: {
            r2: mlMetrics.carbon.metrics.r2,
            mae: mlMetrics.carbon.metrics.mae,
            rmse: mlMetrics.carbon.metrics.rmse,
            persistenceR2: mlMetrics.carbon.persistenceMetrics.r2,
            persistenceMAE: mlMetrics.carbon.persistenceMetrics.mae,
          },
          trainDays: mlMetrics.trainDays,
          testDays: mlMetrics.testDays,
          alpha: mlMetrics.alpha,
          seed: mlMetrics.seed,
          datasetLabel: 'Synthetic educational telemetry (seeded, deterministic)',
        }
      : null,
  };
}

// ---------------------------------------------------------------------------
// Canonical schedule CSV string for hashing
// ---------------------------------------------------------------------------
export function canonicalScheduleCSV(rows) {
  return scheduleToCSV(rows);
}

// Compute the reproducibility hash for a schedule
export function scheduleHash(rows) {
  return fnv1a32(canonicalScheduleCSV(rows));
}
