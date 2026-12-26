// WattWindow live verdict formatter.
// Pure functions: no DOM, no state, no randomness. Same input -> same output.
// All numbers are engine-computed from telemetry; nothing is hardcoded.

import { computeOnPeakKWhShifted } from './optimizer.js';

// Build the structured verdict from baseline + current telemetry.
export function computeVerdict(baselineTelemetry, currentTelemetry) {
  const billBefore = baselineTelemetry.billUSD;
  const billAfter = currentTelemetry.billUSD;
  const billDelta = billAfter - billBefore;
  const billDeltaPct = billBefore !== 0 ? (billDelta / billBefore) * 100 : 0;

  const carbonBeforeKG = baselineTelemetry.carbonKG;
  const carbonAfterKG = currentTelemetry.carbonKG;
  const carbonDeltaKG = carbonAfterKG - carbonBeforeKG;
  const carbonDeltaPct = carbonBeforeKG !== 0 ? (carbonDeltaKG / carbonBeforeKG) * 100 : 0;

  const onPeakShiftedKWh = computeOnPeakKWhShifted(baselineTelemetry, currentTelemetry);

  return {
    billBefore,
    billAfter,
    billDelta,
    billDeltaPct,
    carbonBeforeKG,
    carbonAfterKG,
    carbonDeltaKG,
    carbonDeltaPct,
    onPeakShiftedKWh,
  };
}

// Format a signed dollar delta like "-$8.27" or "+$1.23".
export function formatSignedUSD(value) {
  const sign = value < 0 ? '-' : '+';
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

// Format a signed percent like "-66.4%" or "+3.1%".
export function formatSignedPct(value) {
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(1)}%`;
}

// Format a signed kg value like "-7.39 kg" or "+0.50 kg".
export function formatSignedKG(value) {
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)} kg`;
}

// Build the three verdict segments for the strip.
// Each segment: { id, label, value, delta, tone }
// tone: 'good' | 'bad' | 'neutral'
export function buildVerdictSegments(baselineTelemetry, currentTelemetry) {
  const v = computeVerdict(baselineTelemetry, currentTelemetry);

  const billTone = v.billDelta < -1e-9 ? 'good' : v.billDelta > 1e-9 ? 'bad' : 'neutral';
  const carbonTone = v.carbonDeltaKG < -1e-9 ? 'good' : v.carbonDeltaKG > 1e-9 ? 'bad' : 'neutral';
  const peakTone = v.onPeakShiftedKWh > 1e-9 ? 'good' : 'neutral';

  return [
    {
      id: 'bill',
      label: 'Daily bill',
      value: `$${v.billBefore.toFixed(2)} -> $${v.billAfter.toFixed(2)}`,
      delta: `${formatSignedUSD(v.billDelta)} (${formatSignedPct(v.billDeltaPct)})`,
      tone: billTone,
    },
    {
      id: 'peak',
      label: 'Off-peak shift',
      value: `${v.onPeakShiftedKWh.toFixed(1)} kWh moved off peak`,
      delta: '',
      tone: peakTone,
    },
    {
      id: 'carbon',
      label: 'Daily CO2',
      value: `${v.carbonBeforeKG.toFixed(1)} -> ${v.carbonAfterKG.toFixed(1)} kg`,
      delta: `${formatSignedKG(v.carbonDeltaKG)} (${formatSignedPct(v.carbonDeltaPct)})`,
      tone: carbonTone,
    },
  ];
}

// Build a single plain-English headline string summarizing the verdict.
// Used for the screen-reader live region.
export function formatVerdictHeadline(baselineTelemetry, currentTelemetry) {
  const v = computeVerdict(baselineTelemetry, currentTelemetry);
  const billPart = `Daily bill $${v.billBefore.toFixed(2)} to $${v.billAfter.toFixed(2)} (${formatSignedPct(v.billDeltaPct)})`;
  const peakPart = `${v.onPeakShiftedKWh.toFixed(1)} kWh shifted off peak`;
  const carbonPart = `CO2 ${v.carbonBeforeKG.toFixed(1)} to ${v.carbonAfterKG.toFixed(1)} kg (${formatSignedKG(v.carbonDeltaKG)})`;
  return `${billPart}; ${peakPart}; ${carbonPart}`;
}
