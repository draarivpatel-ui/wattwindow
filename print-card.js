// WattWindow ink-friendly 1-page printable refrigerator shift card.
// Renders tonight's optimized run window for each appliance, exact avoided
// kg CO2 and bill savings vs naive evening timing, and the grid peak hours
// to skip. All dynamic values are rendered via pure textContent (zero XSS).
// Pure model builder is exported for unit testing; DOM wiring is guarded so
// the module is importable in Node. Zero external URLs. Zero Math.random().

import { buildDataset, PRESETS, PRESET_ORDER, hourIndex } from './src/engine/presets.js';
import { optimize, evaluateBaseline, evaluateForecastVsOracle, computeTelemetry, solveFlows } from './src/engine/optimizer.js';
import { trainForecaster, forecastNext24h, buildPresetForecastContext } from './src/engine/ml-forecast.js';
import { computeStorageAttribution, buildAttributionCards } from './src/engine/attribution.js';
import { computeParetoFrontier, buildParetoSummaryRows } from './src/engine/pareto.js';
import { computeResilienceComparison, buildResiliencePrintLine, DEFAULT_RESILIENCE_SCENARIO } from './src/engine/resilience.js';
import { computeDisclosedSensitivitySweep, buildSensitivityPrintLine } from './src/engine/sensitivity.js';

// Peak window: 16:00-21:00 (hours 16, 17, 18, 19, 20). Matches the app's
// peak-zone shading and telemetry definitions.
const PEAK_START = 16;
const PEAK_END = 21; // exclusive

// ---------------------------------------------------------------------------
// Pure model builder (no DOM, fully unit-testable)
// ---------------------------------------------------------------------------

// Format an hour index (0-23) as "HH:00".
function formatHour(h) {
  return String(((h % 24) + 24) % 24).padStart(2, '0') + ':00';
}

// Find the run windows for an appliance from its 24-hour placement array.
// For block appliances: returns [{start, end}] with the contiguous block.
// For splittable (EV): returns one entry per contiguous charged run.
// Returns array of { start, end, label } where end is exclusive.
export function findRunWindows(placement, app) {
  const windows = [];
  let runStart = -1;
  for (let h = 0; h <= 24; h++) {
    const val = h < 24 ? (placement[h] || 0) : 0;
    if (val > 1e-6 && runStart < 0) {
      runStart = h;
    } else if (val <= 1e-6 && runStart >= 0) {
      windows.push({
        start: runStart,
        end: h, // exclusive
        label: `${formatHour(runStart)} to ${formatHour(h)}`,
      });
      runStart = -1;
    }
  }
  return windows;
}

// Build the complete shift card model from engine results.
// dataset: from buildDataset()
// baselineResult: from evaluateBaseline()
// optimizedResult: from optimize() or evaluateForecastVsOracle().mlRealized
// attributionResult: optional from computeStorageAttribution() for the
//   storage vs shifting breakdown section
// paretoResult: optional from computeParetoFrontier() for the
//   bill vs carbon frontier summary section
// resilienceResult: optional from computeResilienceComparison() for the
//   1-line grid-event resilience summary
// sensitivityResult: optional from computeSensitivitySweep() for the
//   1-line forecast uncertainty sensitivity summary
// Returns a plain object with all display-ready strings (no DOM references).
export function buildShiftCardModel(dataset, baselineResult, optimizedResult, attributionResult = null, paretoResult = null, resilienceResult = null, sensitivityResult = null) {
  const baseline = baselineResult.telemetry;
  const optimized = optimizedResult.telemetry;

  const billSavings = baseline.billUSD - optimized.billUSD;
  const carbonSavingsKG = baseline.carbonKG - optimized.carbonKG;

  // Per-appliance run windows from the optimized placements.
  const appliances = [];
  for (const app of dataset.appliances) {
    const placement = optimizedResult.placements[app.id];
    if (!placement) continue;
    const runs = findRunWindows(placement, app);
    if (runs.length === 0) continue;

    // Determine power label.
    let powerLabel;
    if (app.type === 'splittable') {
      powerLabel = `up to ${app.maxKW} kW`;
    } else {
      powerLabel = `${app.powerKW} kW`;
    }

    appliances.push({
      id: app.id,
      name: app.name,
      powerLabel,
      runs: runs.map((r) => r.label),
      // Flag if any run overlaps the peak window.
      overlapsPeak: runs.some((r) => {
        for (let h = r.start; h < r.end; h++) {
          const hi = hourIndex(h);
          if (hi >= PEAK_START && hi < PEAK_END) return true;
        }
        return false;
      }),
    });
  }

  // Storage attribution breakdown (optional).
  const model = {
    presetName: dataset.presetName,
    peakHoursLabel: `${formatHour(PEAK_START)} to ${formatHour(PEAK_END)}`,
    billSavingsUSD: billSavings,
    billSavingsLabel: `$${Math.abs(billSavings).toFixed(2)}`,
    carbonSavingsKG,
    carbonSavingsLabel: `${Math.abs(carbonSavingsKG).toFixed(2)} kg`,
    baselineBillLabel: `$${baseline.billUSD.toFixed(2)}`,
    optimizedBillLabel: `$${optimized.billUSD.toFixed(2)}`,
    baselineCarbonLabel: `${baseline.carbonKG.toFixed(2)} kg`,
    optimizedCarbonLabel: `${optimized.carbonKG.toFixed(2)} kg`,
    appliances,
  };

  if (attributionResult) {
    const cards = buildAttributionCards(attributionResult);
    model.attribution = {
      shiftOnlyBillLabel: cards[0].billLabel,
      shiftOnlyCarbonLabel: cards[0].carbonLabel,
      shiftOnlyAnnualBillLabel: cards[0].annualizedBillLabel,
      batteryAddedBillLabel: cards[1].billLabel,
      batteryAddedCarbonLabel: cards[1].carbonLabel,
      batteryAddedAnnualBillLabel: cards[1].annualizedBillLabel,
      doubleAddedBillLabel: cards[2].billLabel,
      doubleAddedAnnualBillLabel: cards[2].annualizedBillLabel,
    };
  }

  if (paretoResult) {
    const rows = buildParetoSummaryRows(paretoResult);
    model.pareto = {
      rows: rows.map((r) => ({
        label: `${r.label} (${r.lambdaLabel})`,
        billLabel: r.billLabel,
        carbonLabel: r.carbonLabel,
        macLabel: r.unplacedLabel ? r.macLabel + ' (' + r.unplacedLabel + ')' : r.macLabel,
      })),
    };
  }

  if (resilienceResult) {
    model.resilienceLine = buildResiliencePrintLine(resilienceResult);
  }

  if (sensitivityResult) {
    model.sensitivityLine = buildSensitivityPrintLine(sensitivityResult);
  }

  return model;
}

// ---------------------------------------------------------------------------
// DOM wiring (browser only; guarded for Node import)
// ---------------------------------------------------------------------------

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  // Read current plan state from the live DOM (same approach as share.js).
  function readStateFromDom() {
    const activePreset = document.querySelector('.preset-btn.active');
    const presetId = activePreset ? activePreset.getAttribute('data-preset') : PRESET_ORDER[0];
    const peakSlider = document.getElementById('peak-price-slider');
    const offpeakSlider = document.getElementById('offpeak-price-slider');
    const lambdaSlider = document.getElementById('lambda-slider');
    const sourceRadio = document.querySelector('input[name="schedule-source"]:checked');
    return {
      presetId: presetId || PRESET_ORDER[0],
      peakPrice: peakSlider ? parseFloat(peakSlider.value) : 0.32,
      offpeakPrice: offpeakSlider ? parseFloat(offpeakSlider.value) : 0.08,
      lambda: lambdaSlider ? parseFloat(lambdaSlider.value) : 0,
      scheduleSource: sourceRadio ? sourceRadio.value : 'oracle',
    };
  }

  // Build a custom tariff array from the slider values, matching the app's
  // applyTariffOverride logic: peak hours get peakPrice, early hours get
  // offpeakPrice, mid hours get a 30% blend.
  function buildCustomTariff(preset, peakPrice, offpeakPrice) {
    const tariff = [...preset.tariff];
    for (let h = 0; h < 24; h++) {
      if (h >= 16 && h < 21) tariff[h] = peakPrice;
      else if (h < 6) tariff[h] = offpeakPrice;
      else tariff[h] = offpeakPrice + (peakPrice - offpeakPrice) * 0.3;
    }
    return tariff;
  }

  // Compute baseline + optimized results for the current DOM state.
  function computeResults(state) {
    const preset = PRESETS[state.presetId] || PRESETS[PRESET_ORDER[0]];
    const customTariff = buildCustomTariff(preset, state.peakPrice, state.offpeakPrice);

    const dataset = buildDataset(state.presetId, {
      lambda: state.lambda,
      tariff: customTariff,
    });

    const baselineResult = evaluateBaseline(dataset);

    // Always train and forecast for the sensitivity panel
    const models = trainForecaster(12025, 0.5);
    const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);
    const mlForecast = forecastNext24h(
      models.solar.model,
      models.carbon.model,
      contextProvider,
      initialLaggedIrradiance
    );

    let optimizedResult;
    if (state.scheduleSource === 'ml') {
      // ML mode: plan on forecast, evaluate on actuals.
      const evalResult = evaluateForecastVsOracle(dataset, mlForecast);
      optimizedResult = evalResult.mlRealized;
    } else {
      optimizedResult = optimize(dataset);
    }

    return {
      dataset,
      baselineResult,
      optimizedResult,
      attributionResult: computeStorageAttribution(dataset),
      paretoResult: computeParetoFrontier(dataset),
      resilienceResult: computeResilienceComparison(dataset, DEFAULT_RESILIENCE_SCENARIO),
      sensitivityResult: computeDisclosedSensitivitySweep(dataset, mlForecast),
    };
  }

  // Render the shift card into the #print-shift-card container.
  // Every dynamic value goes through textContent. No innerHTML with
  // user-influenced data anywhere. Zero XSS surface.
  function renderShiftCard(model) {
    const container = document.getElementById('print-shift-card');
    if (!container) return;
    container.textContent = '';

    const el = (tag, className, text) => {
      const node = document.createElement(tag);
      if (className) node.className = className;
      if (text !== undefined && text !== null) node.textContent = String(text);
      return node;
    };

    // Header
    container.appendChild(el('h2', 'print-card-title', 'WattWindow Shift Card'));
    container.appendChild(el('p', 'print-card-subtitle', model.presetName));

    // Peak hours warning
    const peakBox = el('div', 'print-card-peak');
    peakBox.appendChild(el('strong', null, 'SKIP PEAK HOURS: ' + model.peakHoursLabel));
    peakBox.appendChild(el('span', null, ' Electricity costs about 4x more and grid carbon spikes during this window.'));
    container.appendChild(peakBox);

    // Appliance run table
    const table = el('table', 'print-card-table');
    const thead = el('thead');
    const headRow = el('tr');
    headRow.appendChild(el('th', null, 'Appliance'));
    headRow.appendChild(el('th', null, 'Run Tonight'));
    headRow.appendChild(el('th', null, 'Power'));
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    for (const app of model.appliances) {
      const row = el('tr');
      row.appendChild(el('td', 'print-card-app-name', app.name));
      row.appendChild(el('td', null, app.runs.join(', ')));
      row.appendChild(el('td', null, app.powerLabel));
      tbody.appendChild(row);
    }
    table.appendChild(tbody);
    container.appendChild(table);

    // Savings summary
    const savings = el('div', 'print-card-savings');
    savings.appendChild(el('h3', null, 'You Save Tonight'));
    const billLine = el('p', 'print-card-saving-line');
    billLine.appendChild(el('strong', null, model.billSavingsLabel));
    billLine.appendChild(el('span', null, ` off your electric bill (${model.optimizedBillLabel} vs ${model.baselineBillLabel} naive evening)`));
    savings.appendChild(billLine);
    const carbonLine = el('p', 'print-card-saving-line');
    carbonLine.appendChild(el('strong', null, model.carbonSavingsLabel + ' CO2'));
    carbonLine.appendChild(el('span', null, ` avoided (${model.optimizedCarbonLabel} vs ${model.baselineCarbonLabel} naive evening)`));
    savings.appendChild(carbonLine);
    container.appendChild(savings);

    // Storage attribution breakdown (if available)
    if (model.attribution) {
      const attrBox = el('div', 'print-card-savings');
      attrBox.appendChild(el('h3', null, 'Shifting vs Battery Breakdown'));
      const shiftLine = el('p', 'print-card-saving-line');
      shiftLine.appendChild(el('strong', null, model.attribution.shiftOnlyBillLabel + '/day'));
      shiftLine.appendChild(el('span', null, ` from smart shifting alone (${model.attribution.shiftOnlyAnnualBillLabel})`));
      attrBox.appendChild(shiftLine);
      const battLine = el('p', 'print-card-saving-line');
      battLine.appendChild(el('strong', null, model.attribution.batteryAddedBillLabel + '/day'));
      battLine.appendChild(el('span', null, ` additional from a 10 kWh home battery (${model.attribution.batteryAddedAnnualBillLabel})`));
      attrBox.appendChild(battLine);
      const dblLine = el('p', 'print-card-saving-line');
      dblLine.appendChild(el('strong', null, model.attribution.doubleAddedBillLabel + '/day'));
      dblLine.appendChild(el('span', null, ` additional from doubling to 20 kWh (${model.attribution.doubleAddedAnnualBillLabel})`));
      attrBox.appendChild(dblLine);
      container.appendChild(attrBox);
    }

    // Pareto frontier summary (if available)
    if (model.pareto) {
      const paretoBox = el('div', 'print-card-savings');
      paretoBox.appendChild(el('h3', null, 'Bill vs Carbon Frontier'));
      const paretoTable = el('table', 'print-card-table');
      const pHead = el('thead');
      const pHeadRow = el('tr');
      pHeadRow.appendChild(el('th', null, 'Carbon Weight'));
      pHeadRow.appendChild(el('th', null, 'Daily Bill'));
      pHeadRow.appendChild(el('th', null, 'Daily CO2'));
      pHeadRow.appendChild(el('th', null, 'Cost per Tonne Avoided'));
      pHead.appendChild(pHeadRow);
      paretoTable.appendChild(pHead);
      const pBody = el('tbody');
      for (const row of model.pareto.rows) {
        const tr = el('tr');
        tr.appendChild(el('td', null, row.label));
        tr.appendChild(el('td', null, row.billLabel));
        tr.appendChild(el('td', null, row.carbonLabel));
        tr.appendChild(el('td', null, row.macLabel));
        pBody.appendChild(tr);
      }
      paretoTable.appendChild(pBody);
      paretoBox.appendChild(paretoTable);
      container.appendChild(paretoBox);
    }

    // Resilience summary (1 line, if available)
    if (model.resilienceLine) {
      container.appendChild(
        el('p', 'print-card-resilience', model.resilienceLine)
      );
    }

    // Sensitivity summary (1 line, if available)
    if (model.sensitivityLine) {
      container.appendChild(
        el('p', 'print-card-sensitivity', model.sensitivityLine)
      );
    }

    // Footer
    container.appendChild(
      el('p', 'print-card-footer', 'Generated offline by WattWindow. Zero backend, zero tracking. Same input, same plan, every time.')
    );
  }

  function populateShiftCard() {
    const state = readStateFromDom();
    const { dataset, baselineResult, optimizedResult, attributionResult, paretoResult, resilienceResult, sensitivityResult } = computeResults(state);
    const model = buildShiftCardModel(dataset, baselineResult, optimizedResult, attributionResult, paretoResult, resilienceResult, sensitivityResult);
    renderShiftCard(model);
  }

  function wirePrintButton() {
    window.addEventListener('beforeprint', populateShiftCard);
    const btn = document.getElementById('print-shift-card-btn');
    if (!btn) return;
    btn.addEventListener('click', () => {
      populateShiftCard();
      window.print();
    });
  }

  wirePrintButton();
}
