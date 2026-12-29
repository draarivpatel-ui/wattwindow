// WattWindow main application module.
// Wires the deterministic engine to the DOM. Zero external dependencies.

import {
  PRESETS,
  PRESET_ORDER,
  DEFAULT_PRESET,
  buildDataset,
  hourIndex,
} from './engine/presets.js';
import { validateSchedule, placementViolationReason } from './engine/constraints.js';
import {
  optimize,
  evaluateBaseline,
  solveFlows,
  buildBaselinePlacements,
  evaluateForecastVsOracle,
  computeTelemetry,
  computeOnPeakKWhShifted,
} from './engine/optimizer.js';
import { trainForecaster, forecastNext24h, buildPresetForecastContext } from './engine/ml-forecast.js';
import { buildVerdictSegments, formatVerdictHeadline } from './engine/verdict.js';
import { computeStorageAttribution, buildAttributionCards, formatUSD, formatKG, formatKW } from './engine/attribution.js';
import { computeParetoFrontier, buildParetoSummaryRows, PARETO_WEIGHTS } from './engine/pareto.js';
import {
  RESILIENCE_SCENARIOS,
  RESILIENCE_SCENARIO_ORDER,
  DEFAULT_RESILIENCE_SCENARIO,
  computeResilienceComparison,
  buildResilienceSummaryRows,
} from './engine/resilience.js';
import {
  DEFAULT_SHOCK,
  computeShockComparison,
  describeReplan,
  describeSurvival,
  formatClock,
  formatDuration,
  formatMoney,
  formatRunHours,
  formatSigned,
} from './engine/shocks.js';
import {
  SENSITIVITY_LEVELS,
  SENSITIVITY_LEVEL_ORDER,
  DEFAULT_SENSITIVITY_LEVEL,
  computeDisclosedSensitivitySweep,
  buildSensitivitySummaryRows,
  buildSensitivityViolationSummary,
  sensitivityToCSV,
} from './engine/sensitivity.js';
import {
  scheduleToCSV,
  summaryToCSV,
  buildJSONReport,
  scheduleHash,
} from './engine/export.js';

// ---------------------------------------------------------------------------
// Application state
// ---------------------------------------------------------------------------
const state = {
  presetId: DEFAULT_PRESET,
  dataset: null, // ALWAYS the actuals dataset (never forecast-substituted)
  scheduleSource: 'oracle', // 'oracle' | 'ml'
  lambda: 0,
  peakPrice: 0.32,
  offpeakPrice: 0.08,
  placements: null, // current user-edited placements
  baselineResult: null,
  optimizedResult: null, // what's displayed: oracle result or ML-realized result
  currentRows: null,
  mlModels: null,
  mlForecast: null, // { solarForecast, carbonForecast }
  mlEvalResult: null, // { oracle, mlPlanned, mlRealized, forecastDataset } when scheduleSource==='ml'
  attributionResult: null, // { baseline, tiers, attribution } from computeStorageAttribution
  paretoResult: null, // { baseline, points } from computeParetoFrontier
  resilienceScenarioId: DEFAULT_RESILIENCE_SCENARIO,
  resilienceResult: null, // from computeResilienceComparison
  sensitivityResult: null, // from computeSensitivitySweep
  shockResult: null, // from computeShockComparison
  shockId: DEFAULT_SHOCK, // event shown in the shock chart
  shockInspect: false, // whether the shock schedule preview is open
  hash: '',
  demoStep: -1, // -1 = demo not active
  theme: 'light',
  customTariff: null, // user-edited tariff override
};

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k.startsWith('data-')) node.setAttribute(k, v);
    else node.setAttribute(k, v);
  }
  for (const child of children) {
    if (typeof child === 'string') node.appendChild(document.createTextNode(child));
    else if (child) node.appendChild(child);
  }
  return node;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
  return node;
}

// ---------------------------------------------------------------------------
// Initialization
// ---------------------------------------------------------------------------
function init() {
  loadTheme();
  buildPresetButtons();
  trainMLModels();
  selectPreset(DEFAULT_PRESET);
  wireEvents();
  registerServiceWorker();
}

function loadTheme() {
  const saved = localStorage.getItem('wattwindow-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  state.theme = saved || (prefersDark ? 'dark' : 'light');
  applyTheme();
}

function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.theme);
  const icon = $('theme-icon');
  if (icon) icon.textContent = state.theme === 'dark' ? 'Light' : 'Dark';
  localStorage.setItem('wattwindow-theme', state.theme);
}

function trainMLModels() {
  state.mlModels = trainForecaster(12025, 0.5);
}

function registerServiceWorker() {
  // Service workers require HTTP(S); they are unavailable on file://.
  // The app itself also requires HTTP(S) because browsers block ES module
  // imports over file://. Serve via any static server (e.g., python3 -m http.server).
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {
      // SW registration failure is non-fatal; app works without it
    });
  }
}

// ---------------------------------------------------------------------------
// Preset selection
// ---------------------------------------------------------------------------
function buildPresetButtons() {
  const container = $('preset-buttons');
  container.innerHTML = '';
  for (const id of PRESET_ORDER) {
    const preset = PRESETS[id];
    const btn = el('button', {
      className: 'preset-btn' + (id === state.presetId ? ' active' : ''),
      'data-preset': id,
      textContent: preset.name,
      title: preset.description,
    });
    btn.addEventListener('click', () => selectPreset(id));
    container.appendChild(btn);
  }
}

function selectPreset(id) {
  state.presetId = id;
  // Reset user-edited placements on every preset switch so drag/edit
  // overrides from the previous preset never carry over (stale placements
  // would produce phantom constraint violations on the new preset, e.g. a
  // 40 kWh EV charge carried onto the 56 kWh road-trip target). Matching
  // the reset pattern used by the lambda slider, schedule source radio,
  // Pareto buttons, tariff override, and demo reset.
  state.placements = null;
  state.customTariff = null;
  // Expose tariff mode to share.js so copied links encode 'native' when the
  // tariff is the untouched preset and 'custom' when a slider override is active.
  if (document.body) document.body.setAttribute('data-tariff-mode', 'native');
  const preset = PRESETS[id];
  state.peakPrice = Math.max(...preset.tariff);
  state.offpeakPrice = Math.min(...preset.tariff);

  // Update slider positions
  const peakSlider = $('peak-price-slider');
  const offpeakSlider = $('offpeak-price-slider');
  if (peakSlider) {
    peakSlider.value = String(state.peakPrice);
    $('peak-price-value').textContent = state.peakPrice.toFixed(2);
  }
  if (offpeakSlider) {
    offpeakSlider.value = String(state.offpeakPrice);
    $('offpeak-price-value').textContent = state.offpeakPrice.toFixed(2);
  }

  // Update active button styling
  document.querySelectorAll('.preset-btn').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-preset') === id);
  });

  recomputeAll();
}

// ---------------------------------------------------------------------------
// Core recompute pipeline
// ---------------------------------------------------------------------------
// Build the ACTUALS dataset. Solar and carbon are always the preset's realized
// values. The ML forecast is NEVER substituted into this dataset; it is used
// only for planning (via evaluateForecastVsOracle) and then evaluated on actuals.
function currentDataset() {
  return buildDataset(state.presetId, {
    lambda: state.lambda,
    tariff: state.customTariff,
  });
}

function recomputeAll() {
  // state.dataset is ALWAYS the actuals dataset
  state.dataset = currentDataset();

  // Always compute the ML forecast for the sensitivity panel, regardless of
  // schedule source. Uses ONLY forecast-available weather (preset.weatherForecast),
  // never preset.solar or preset.carbon. In ML mode this same forecast drives
  // the forecast-vs-oracle evaluation; in oracle mode it feeds only the
  // sensitivity sweep.
  if (state.mlModels) {
    computeMLForecast();
  } else {
    state.mlForecast = null;
  }

  // Forecast-vs-oracle evaluation only runs in ML mode
  if (state.scheduleSource === 'ml' && state.mlForecast) {
    state.mlEvalResult = evaluateForecastVsOracle(state.dataset, state.mlForecast);
  } else {
    state.mlEvalResult = null;
  }

  // Baseline (always evaluated on actuals)
  state.baselineResult = evaluateBaseline(state.dataset);

  // Optimized result (computed first so placements can default to it)
  if (state.scheduleSource === 'ml' && state.mlForecast) {
    // ML mode: plan on forecast, evaluate placements on ACTUALS.
    // state.optimizedResult becomes the ML-realized result (honest assessment).
    state.optimizedResult = state.mlEvalResult.mlRealized;
  } else {
    // Oracle mode: plan and evaluate on actuals (perfect foresight)
    state.optimizedResult = optimize(state.dataset);
  }

  // Current placements: default to optimized on first load so the verdict
  // strip immediately shows baseline -> optimized savings (the first-10s hook).
  // Once the user interacts (drag, baseline button, etc.), placements are
  // explicitly set and this block is skipped.
  if (!state.placements) {
    const result = state.optimizedResult;
    state.placements = {
      ev: result.rows.map((r) => r.evKW),
      dishwasher: result.rows.map((r) => r.dishwasherKW),
      laundry: result.rows.map((r) => r.laundryKW),
      pool_pump: result.rows.map((r) => r.poolPumpKW),
      water_heater: result.rows.map((r) => r.waterHeaterKW),
    };
  }

  // Solve flows for current placements (on actuals)
  state.currentRows = solveFlows(state.placements, state.dataset);

  // Hash (over the displayed/detailed schedule rows)
  state.hash = scheduleHash(state.optimizedResult.rows);

  // Storage attribution: run optimizer across 3 storage tiers on the active dataset
  state.attributionResult = computeStorageAttribution(state.dataset);

  // Pareto frontier: run optimizer across 5 carbon-weight settings on the active dataset
  state.paretoResult = computeParetoFrontier(state.dataset);

  // Resilience simulator: compare 3 strategies against the selected grid event
  state.resilienceResult = computeResilienceComparison(state.dataset, state.resilienceScenarioId);

  // Grid shocks: re-plan the active day for 3 grid events. Reads the user's
  // placements for comparison and never writes them.
  state.shockResult = computeShockComparison(state.dataset, state.placements);

  // Forecast uncertainty sensitivity: sweep +/-20% forecast error on the ML
  // forecast. Uses disclosed weight selection: evaluated at the user's
  // carbon weight when forecast error actually changes schedule decisions
  // there, otherwise at a disclosed balanced carbon weight so the panel
  // never renders a misleading flat line at the default bill-only weight.
  if (state.mlForecast) {
    state.sensitivityResult = computeDisclosedSensitivitySweep(state.dataset, state.mlForecast);
  } else {
    state.sensitivityResult = null;
  }

  // Render everything
  renderVerdict();
  renderTariffChart();
  renderScheduleGrid();
  renderBatteryChart();
  renderTelemetry();
  renderAttributionComparator();
  renderParetoExplorer();
  renderResilienceSimulator();
  renderShockComparator();
  renderSensitivityPanel();
  renderMLMetrics();
  renderHash();
  renderForecastValue();
}

function computeMLForecast() {
  const preset = PRESETS[state.presetId];
  // buildPresetForecastContext reads ONLY preset.weatherForecast.
  // It never accesses preset.solar or preset.carbon (verified by unit tests
  // that pass a preset with solar: null, carbon: null).
  const { contextProvider, initialLaggedIrradiance } = buildPresetForecastContext(preset);

  state.mlForecast = forecastNext24h(
    state.mlModels.solar.model,
    state.mlModels.carbon.model,
    contextProvider,
    initialLaggedIrradiance
  );
}

// ---------------------------------------------------------------------------
// Verdict Strip
// ---------------------------------------------------------------------------
function renderVerdict() {
  const container = $('verdict-segments');
  if (!container) return;
  container.innerHTML = '';

  const base = state.baselineResult.telemetry;
  const active = computeTelemetry(state.currentRows, state.dataset);
  const segments = buildVerdictSegments(base, active);

  for (const seg of segments) {
    const children = [
      el('span', { className: 'verdict-label', textContent: seg.label }),
      el('span', { className: 'verdict-value', textContent: seg.value }),
    ];
    if (seg.delta) {
      children.push(el('span', { className: `verdict-delta ${seg.tone}`, textContent: seg.delta }));
    }
    container.appendChild(el('div', { className: 'verdict-segment' }, children));
  }

  const sr = $('verdict-sr');
  if (sr) sr.textContent = formatVerdictHeadline(base, active);
}

// ---------------------------------------------------------------------------
// Tariff Chart (SVG)
// ---------------------------------------------------------------------------
function renderTariffChart() {
  const svg = $('tariff-chart');
  svg.innerHTML = '';

  const W = 960;
  const H = 320;
  const padL = 56;
  const padR = 56;
  const padT = 48;
  const padB = 40;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const barW = plotW / 24;

  const ds = state.dataset;
  const maxPrice = Math.max(...ds.tariff) * 1.15;
  const maxSolar = Math.max(...ds.solar, 1) * 1.15;
  const maxCarbon = Math.max(...ds.carbon) * 1.15;

  // Y-axis gridlines and tick labels (price scale)
  const yTicks = [
    { value: 0, label: '$0.00' },
    { value: maxPrice / 2, label: `$${(maxPrice / 2).toFixed(2)}` },
    { value: maxPrice, label: `$${maxPrice.toFixed(2)}` },
  ];
  for (const tick of yTicks) {
    const ty = padT + plotH - (tick.value / maxPrice) * plotH;
    if (tick.value > 0) {
      svg.appendChild(
        svgEl('line', {
          x1: padL,
          y1: ty,
          x2: W - padR,
          y2: ty,
          stroke: 'var(--border)',
          'stroke-width': 1,
          'stroke-dasharray': '2 4',
          opacity: 0.6,
        })
      );
    }
    const label = svgEl('text', {
      x: padL - 6,
      y: ty + 3,
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = tick.label;
    svg.appendChild(label);
  }

  // Peak zone shading (16:00-21:00)
  const peakX = padL + 16 * barW;
  const peakW = 5 * barW;
  svg.appendChild(
    svgEl('rect', {
      x: peakX,
      y: padT,
      width: peakW,
      height: plotH,
      fill: 'var(--peak-zone)',
      stroke: 'var(--peak-zone-border)',
      'stroke-dasharray': '4 3',
      rx: 4,
    })
  );
  const peakLabel = svgEl('text', {
    x: peakX + peakW / 2,
    y: padT + 14,
    'text-anchor': 'middle',
    'font-size': '11',
    'font-weight': '700',
    fill: 'var(--danger)',
  });
  peakLabel.textContent = 'PEAK 16-21';
  svg.appendChild(peakLabel);

  // Price bars
  for (let h = 0; h < 24; h++) {
    const barH = (ds.tariff[h] / maxPrice) * plotH;
    const x = padL + h * barW + 2;
    const y = padT + plotH - barH;
    const isPeak = h >= 16 && h < 21;
    svg.appendChild(
      svgEl('rect', {
        x,
        y,
        width: barW - 4,
        height: barH,
        fill: isPeak ? 'var(--danger)' : 'var(--accent)',
        opacity: isPeak ? '0.85' : '0.55',
        rx: 2,
        'data-hour': h,
        class: 'chart-bar',
        style: 'cursor:pointer',
      })
    );
  }

  // Solar line (actual)
  const solarPoints = [];
  for (let h = 0; h < 24; h++) {
    const x = padL + h * barW + barW / 2;
    const y = padT + plotH - (ds.solar[h] / maxSolar) * plotH;
    solarPoints.push(`${x},${y}`);
  }
  svg.appendChild(
    svgEl('polyline', {
      points: solarPoints.join(' '),
      fill: 'none',
      stroke: 'var(--solar)',
      'stroke-width': 2.5,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    })
  );

  // ML forecast overlay (if in ML mode)
  if (state.scheduleSource === 'ml' && state.mlForecast) {
    const fcPoints = [];
    for (let h = 0; h < 24; h++) {
      const x = padL + h * barW + barW / 2;
      const y = padT + plotH - (state.mlForecast.solarForecast[h] / maxSolar) * plotH;
      fcPoints.push(`${x},${y}`);
    }
    svg.appendChild(
      svgEl('polyline', {
        points: fcPoints.join(' '),
        fill: 'none',
        stroke: 'var(--solar-forecast)',
        'stroke-width': 2,
        'stroke-dasharray': '6 4',
        'stroke-linejoin': 'round',
      })
    );
  }

  // Carbon line
  const carbonPoints = [];
  for (let h = 0; h < 24; h++) {
    const x = padL + h * barW + barW / 2;
    const y = padT + plotH - (ds.carbon[h] / maxCarbon) * plotH;
    carbonPoints.push(`${x},${y}`);
  }
  svg.appendChild(
    svgEl('polyline', {
      points: carbonPoints.join(' '),
      fill: 'none',
      stroke: 'var(--carbon)',
      'stroke-width': 2,
      'stroke-dasharray': '3 3',
      'stroke-linejoin': 'round',
    })
  );

  // Hour labels
  for (let h = 0; h < 24; h += 2) {
    const label = svgEl('text', {
      x: padL + h * barW + barW / 2,
      y: H - padB + 18,
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = String(h).padStart(2, '0');
    svg.appendChild(label);
  }

  // Axis labels
  const priceAxisLabel = svgEl('text', {
    x: 14,
    y: padT + plotH / 2,
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'var(--text-muted)',
    transform: `rotate(-90 14 ${padT + plotH / 2})`,
  });
  priceAxisLabel.textContent = 'Price $/kWh';
  svg.appendChild(priceAxisLabel);

  // Legend (positioned in top padding area, above the plot)
  const legendY = 20;
  const carbonMinG = Math.round(Math.min(...ds.carbon) * 1000);
  const carbonMaxG = Math.round(Math.max(...ds.carbon) * 1000);
  const legendItems = [
    { color: 'var(--accent)', label: 'Price', x: padL + 200 },
    { color: 'var(--solar)', label: 'Solar actual', x: padL + 280 },
    { color: 'var(--carbon)', label: `Carbon ${carbonMinG}-${carbonMaxG} gCO2/kWh`, x: padL + 400 },
  ];
  if (state.scheduleSource === 'ml') {
    legendItems.push({ color: 'var(--solar-forecast)', label: 'ML forecast', x: padL + 590 });
  }
  for (const item of legendItems) {
    svg.appendChild(svgEl('rect', { x: item.x, y: legendY - 8, width: 12, height: 3, fill: item.color, rx: 1 }));
    const t = svgEl('text', { x: item.x + 16, y: legendY - 3, 'font-size': '10', fill: 'var(--text-muted)' });
    t.textContent = item.label;
    svg.appendChild(t);
  }

  // Click/hover inspection
  svg.querySelectorAll('.chart-bar').forEach((bar) => {
    bar.addEventListener('click', () => inspectHour(parseInt(bar.getAttribute('data-hour'), 10)));
    bar.addEventListener('mouseenter', () => inspectHour(parseInt(bar.getAttribute('data-hour'), 10)));
  });
}

function inspectHour(h) {
  const ds = state.dataset;
  const row = state.currentRows[h];
  const inspector = $('hour-inspector');
  const content = $('inspector-content');
  inspector.hidden = false;
  content.textContent =
    `Hour ${String(h).padStart(2, '0')}:00 | Price $${ds.tariff[h].toFixed(3)}/kWh | ` +
    `Solar ${ds.solar[h].toFixed(2)} kW | Carbon ${Math.round(ds.carbon[h] * 1000)} gCO2/kWh | ` +
    `Import ${row.gridImportKW.toFixed(2)} kW | Export ${row.gridExportKW.toFixed(2)} kW | ` +
    `Battery SoC ${row.batterySocPct.toFixed(1)}%`;
}

// ---------------------------------------------------------------------------
// Schedule Grid
// ---------------------------------------------------------------------------
function renderScheduleGrid() {
  const grid = $('schedule-grid');
  grid.innerHTML = '';

  const ds = state.dataset;

  // Header row: empty corner + 24 hour labels
  grid.appendChild(el('div', { className: 'grid-hour-header' }));
  for (let h = 0; h < 24; h++) {
    const isPeak = h >= 16 && h < 21;
    grid.appendChild(
      el('div', {
        className: 'grid-hour-header' + (isPeak ? ' peak' : ''),
        textContent: String(h).padStart(2, '0'),
      })
    );
  }

  // One row per appliance
  for (const app of ds.appliances) {
    // Row label
    const label = el('div', { className: 'grid-row-label' }, [
      el('span', { className: 'grid-color-dot', style: `background:${app.color}` }),
      app.name,
    ]);
    grid.appendChild(label);

    // 24 cells
    for (let h = 0; h < 24; h++) {
      const power = state.placements[app.id][h] || 0;
      const isPeak = h >= 16 && h < 21;
      const hasBlock = power > 1e-6;

      const cell = el('div', {
        className:
          'grid-cell' +
          (isPeak ? ' peak-zone' : '') +
          (hasBlock ? ' has-block' : ''),
        'data-app': app.id,
        'data-hour': h,
        'data-power': hasBlock ? String(power) : '0',
      });

      if (hasBlock) {
        const fill = el('div', {
          className: 'block-fill',
          style: `background:${app.color}`,
          textContent: power.toFixed(1),
        });
        cell.appendChild(fill);

        // Check violation for block appliances
        if (app.type === 'block') {
          const reason = checkCellViolation(app, h);
          if (reason) {
            cell.classList.add('violation');
            cell.title = reason;
          }
        }

        setupDrag(cell, app, h);
        setupKeyboard(cell, app, h, power);
      }

      // Drop target handling
      cell.addEventListener('dragover', (e) => {
        e.preventDefault();
        cell.classList.add('drop-target');
      });
      cell.addEventListener('dragleave', () => cell.classList.remove('drop-target'));
      cell.addEventListener('drop', (e) => {
        e.preventDefault();
        cell.classList.remove('drop-target');
        const appId = e.dataTransfer.getData('text/app-id');
        const fromHour = parseInt(e.dataTransfer.getData('text/from-hour'), 10);
        if (appId && !isNaN(fromHour)) {
          handleDrop(appId, fromHour, h);
        }
      });

      grid.appendChild(cell);
    }
  }

  // Violation banner
  renderViolationBanner();
}

function checkCellViolation(app, hour) {
  // For block appliances, find the block start and check window
  if (app.type !== 'block') return null;
  // Find start of this block
  let start = hour;
  while (start > 0 && state.placements[app.id][start - 1] > 1e-6) start--;
  return placementViolationReason(app, start, state.dataset);
}

function setupDrag(cell, app, hour) {
  cell.setAttribute('draggable', 'true');
  cell.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData('text/app-id', app.id);
    e.dataTransfer.setData('text/from-hour', String(hour));
    e.dataTransfer.effectAllowed = 'move';
  });
}

// Announce schedule changes to screen readers via a polite live region.
function announceScheduleChange(message) {
  let region = $('sr-announcer');
  if (!region) {
    region = el('div', {
      id: 'sr-announcer',
      className: 'sr-only',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    });
    document.body.appendChild(region);
  }
  region.textContent = message;
}

// Keyboard operability for appliance blocks.
// ArrowLeft/ArrowRight: move block start hour by -1/+1.
// Home/End: jump to first/last valid start hour in the appliance's windows.
// Each focusable cell has an accurate ARIA label describing the appliance,
// hour, power draw, and window status.
function setupKeyboard(cell, app, hour, power) {
  cell.setAttribute('tabindex', '0');
  cell.setAttribute('role', 'button');

  // Build accurate ARIA label
  const hourLabel = String(hour).padStart(2, '0') + ':00';
  let ariaLabel = `${app.name} at ${hourLabel}, ${power.toFixed(1)} kW`;
  if (app.type === 'block') {
    const reason = checkCellViolation(app, hour);
    ariaLabel += reason ? `, violation: ${reason}` : ', within allowed window';
  }
  ariaLabel += '. Use arrow keys to move, Home and End to jump to window edges.';
  cell.setAttribute('aria-label', ariaLabel);

  cell.addEventListener('keydown', (e) => {
    const appId = app.id;
    const placements = state.placements[appId];

    if (app.type === 'block') {
      // Find the block start containing this hour
      let blockStart = hour;
      while (blockStart > 0 && placements[blockStart - 1] > 1e-6) blockStart--;

      let newStart = null;
      if (e.key === 'ArrowLeft') {
        newStart = blockStart - 1;
      } else if (e.key === 'ArrowRight') {
        newStart = blockStart + 1;
      } else if (e.key === 'Home') {
        // Jump to earliest valid start across all windows
        newStart = Math.min(...app.windows.map(([ws]) => ws));
      } else if (e.key === 'End') {
        // Jump to latest valid start across all windows
        newStart = Math.max(...app.windows.map(([ws, we]) => we - app.durationHours));
      } else {
        return; // not a handled key
      }

      e.preventDefault();
      if (newStart === null || newStart < 0 || newStart + app.durationHours > 24) return;

      // Clear old position
      for (let i = 0; i < app.durationHours; i++) {
        placements[hourIndex(blockStart + i)] = 0;
      }
      // Set new position
      for (let i = 0; i < app.durationHours; i++) {
        placements[hourIndex(newStart + i)] = app.powerKW;
      }

      const newHourLabel = String(newStart).padStart(2, '0') + ':00';
      announceScheduleChange(`${app.name} moved to ${newHourLabel}`);
      recomputeAll();
      // Re-focus the cell at the new start position after re-render
      requestAnimationFrame(() => {
        const newCell = document.querySelector(
          `.grid-cell[data-app="${appId}"][data-hour="${hourIndex(newStart)}"]`
        );
        if (newCell) newCell.focus();
      });
    } else if (app.type === 'splittable') {
      // EV: move this hour's charge to adjacent hour. Cap the merge at
      // app.maxKW so stacked charges never exceed the rated draw; any excess
      // stays at the source hour. This prevents silent clipping when the
      // plan is serialized into a share link (P2-2).
      let targetHour = null;
      if (e.key === 'ArrowLeft') targetHour = hourIndex(hour - 1);
      else if (e.key === 'ArrowRight') targetHour = hourIndex(hour + 1);
      else return;

      e.preventDefault();
      const power = placements[hour];
      if (power <= 1e-6) return;
      const existing = placements[targetHour] || 0;
      const room = app.maxKW - existing;
      if (room <= 1e-6) return; // target hour already at cap
      const moveAmount = Math.min(power, room);
      placements[hour] = power - moveAmount;
      placements[targetHour] = existing + moveAmount;

      const targetLabel = String(targetHour).padStart(2, '0') + ':00';
      announceScheduleChange(`${app.name} charge moved to ${targetLabel}`);
      recomputeAll();
      requestAnimationFrame(() => {
        const newCell = document.querySelector(
          `.grid-cell[data-app="${appId}"][data-hour="${targetHour}"]`
        );
        if (newCell) newCell.focus();
      });
    }
  });
}

function handleDrop(appId, fromHour, toHour) {
  const app = state.dataset.appliances.find((a) => a.id === appId);
  if (!app) return;

  if (app.type === 'block') {
    // Find the block start containing fromHour
    let blockStart = fromHour;
    while (blockStart > 0 && state.placements[appId][blockStart - 1] > 1e-6) blockStart--;

    // Calculate shift
    const shift = toHour - fromHour;
    const newStart = blockStart + shift;

    // Clear old position
    for (let i = 0; i < app.durationHours; i++) {
      state.placements[appId][hourIndex(blockStart + i)] = 0;
    }
    // Set new position (may be out of window - that's OK, we show violation)
    for (let i = 0; i < app.durationHours; i++) {
      const h = hourIndex(newStart + i);
      state.placements[appId][h] = app.powerKW;
    }
  } else if (app.type === 'splittable') {
    // EV: move this hour's charge to the target hour. Cap the merge at
    // app.maxKW so stacked charges never exceed the rated draw; any excess
    // stays at the source hour. This prevents silent clipping when the
    // plan is serialized into a share link (P2-2).
    const power = state.placements[appId][fromHour];
    const existing = state.placements[appId][toHour] || 0;
    const room = app.maxKW - existing;
    if (room <= 1e-6) return; // target hour already at cap
    const moveAmount = Math.min(power, room);
    state.placements[appId][fromHour] = power - moveAmount;
    state.placements[appId][toHour] = existing + moveAmount;
  }

  recomputeAll();
}

function renderViolationBanner() {
  const banner = $('violation-banner');
  // validateSchedule now detects all-zero (unschedulable) block appliance
  // placements directly, so the violations array is the single source of
  // truth for both engine-level and UI-level disclosure.
  const messages = validateSchedule(state.currentRows, state.dataset);
  if (messages.length > 0) {
    banner.hidden = false;
    banner.textContent = 'Constraint violations: ' + messages.slice(0, 3).join('; ') + (messages.length > 3 ? ` (and ${messages.length - 3} more)` : '');
  } else {
    banner.hidden = true;
  }
}

// ---------------------------------------------------------------------------
// Battery Chart
// ---------------------------------------------------------------------------
function renderBatteryChart() {
  const svg = $('battery-chart');
  svg.innerHTML = '';

  const W = 960;
  const H = 280;
  const padL = 56;
  const padR = 72;
  const padT = 36;
  const padB = 40;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const barW = plotW / 24;

  const rows = state.currentRows;
  const maxPower = Math.max(
    ...rows.map((r) => Math.max(r.gridImportKW, r.gridExportKW, r.batteryChargeKW, r.batteryDischargeKW)),
    1
  );

  const zeroY = padT + plotH / 2;

  // Horizontal reference gridlines + left SoC ticks + right power ticks
  const socTicks = [
    { pct: 100, y: padT },
    { pct: 50, y: zeroY },
    { pct: 0, y: padT + plotH },
  ];
  for (const tick of socTicks) {
    if (tick.pct !== 50) {
      svg.appendChild(
        svgEl('line', {
          x1: padL,
          y1: tick.y,
          x2: W - padR,
          y2: tick.y,
          stroke: 'var(--border)',
          'stroke-width': 1,
          'stroke-dasharray': '2 4',
          opacity: 0.6,
        })
      );
    }
    const label = svgEl('text', {
      x: padL - 6,
      y: tick.y + 3,
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = `${tick.pct}%`;
    svg.appendChild(label);
  }

  const powerTicks = [
    { kw: maxPower, y: padT },
    { kw: 0, y: zeroY },
    { kw: -maxPower, y: padT + plotH },
  ];
  for (const tick of powerTicks) {
    const label = svgEl('text', {
      x: W - padR + 6,
      y: tick.y + 3,
      'text-anchor': 'start',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    if (tick.kw > 0) label.textContent = `+${tick.kw.toFixed(1)} kW`;
    else if (tick.kw < 0) label.textContent = `${tick.kw.toFixed(1)} kW`;
    else label.textContent = '0 kW';
    svg.appendChild(label);
  }

  // Zero line
  svg.appendChild(
    svgEl('line', {
      x1: padL,
      y1: zeroY,
      x2: W - padR,
      y2: zeroY,
      stroke: 'var(--border-strong)',
      'stroke-width': 1,
    })
  );

  // Import (above zero, red) and export (below zero, green) bars
  for (let h = 0; h < 24; h++) {
    const r = rows[h];
    const x = padL + h * barW + 2;
    const halfH = plotH / 2;

    if (r.gridImportKW > 1e-6) {
      const barH = (r.gridImportKW / maxPower) * halfH;
      svg.appendChild(
        svgEl('rect', {
          x,
          y: zeroY - barH,
          width: barW - 4,
          height: barH,
          fill: 'var(--import)',
          opacity: 0.7,
          rx: 2,
        })
      );
    }
    if (r.gridExportKW > 1e-6) {
      const barH = (r.gridExportKW / maxPower) * halfH;
      svg.appendChild(
        svgEl('rect', {
          x,
          y: zeroY,
          width: barW - 4,
          height: barH,
          fill: 'var(--export)',
          opacity: 0.7,
          rx: 2,
        })
      );
    }

    // Battery charge/discharge indicators (small bars at bottom)
    if (r.batteryChargeKW > 1e-6) {
      const barH = (r.batteryChargeKW / maxPower) * 20;
      svg.appendChild(
        svgEl('rect', {
          x,
          y: H - padB - barH,
          width: barW - 4,
          height: barH,
          fill: 'var(--battery)',
          opacity: 0.5,
          rx: 2,
        })
      );
    }
    if (r.batteryDischargeKW > 1e-6) {
      const barH = (r.batteryDischargeKW / maxPower) * 20;
      svg.appendChild(
        svgEl('rect', {
          x,
          y: H - padB - barH,
          width: barW - 4,
          height: barH,
          fill: 'var(--battery)',
          opacity: 0.9,
          rx: 2,
        })
      );
    }
  }

  // SoC line (0-100% mapped to full plot height)
  const socPoints = [];
  for (let h = 0; h < 24; h++) {
    const x = padL + h * barW + barW / 2;
    const y = padT + plotH - (rows[h].batterySocPct / 100) * plotH;
    socPoints.push(`${x},${y}`);
  }
  svg.appendChild(
    svgEl('polyline', {
      points: socPoints.join(' '),
      fill: 'none',
      stroke: 'var(--battery)',
      'stroke-width': 3,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    })
  );

  // SoC dots
  for (let h = 0; h < 24; h++) {
    const x = padL + h * barW + barW / 2;
    const y = padT + plotH - (rows[h].batterySocPct / 100) * plotH;
    svg.appendChild(svgEl('circle', { cx: x, cy: y, r: 3, fill: 'var(--battery)' }));
  }

  // Hour labels
  for (let h = 0; h < 24; h += 2) {
    const label = svgEl('text', {
      x: padL + h * barW + barW / 2,
      y: H - padB + 18,
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = String(h).padStart(2, '0');
    svg.appendChild(label);
  }

  // Legend (positioned in top padding area, above the plot)
  const legendY = 16;
  const legendItems = [
    { color: 'var(--battery)', label: 'Battery SoC %', x: padL },
    { color: 'var(--import)', label: 'Grid import kW', x: padL + 160 },
    { color: 'var(--export)', label: 'Grid export kW', x: padL + 300 },
  ];
  for (const item of legendItems) {
    svg.appendChild(svgEl('rect', { x: item.x, y: legendY - 8, width: 12, height: 3, fill: item.color, rx: 1 }));
    const t = svgEl('text', { x: item.x + 16, y: legendY - 3, 'font-size': '10', fill: 'var(--text-muted)' });
    t.textContent = item.label;
    svg.appendChild(t);
  }
}

// ---------------------------------------------------------------------------
// Telemetry Cards
// ---------------------------------------------------------------------------
function renderTelemetry() {
  const container = $('telemetry-cards');
  container.innerHTML = '';

  const base = state.baselineResult.telemetry;
  const active = computeTelemetry(state.currentRows, state.dataset);
  const isOptimized = scheduleHash(state.currentRows) === state.hash;
  const planLabel = isOptimized ? 'optimized' : 'current plan';
  const onPeakShifted = computeOnPeakKWhShifted(base, active);

  const cards = [
    {
      title: 'Daily Bill',
      baseline: `$${base.billUSD.toFixed(2)}`,
      optimized: `$${active.billUSD.toFixed(2)}`,
      delta: active.billUSD - base.billUSD,
      deltaPct: base.billUSD !== 0 ? ((active.billUSD - base.billUSD) / base.billUSD) * 100 : 0,
      unit: '$',
      lowerIsBetter: true,
      annual: `$${active.annualizedBillUSD.toFixed(0)}/yr ${planLabel} vs $${base.annualizedBillUSD.toFixed(0)}/yr baseline`,
    },
    {
      title: 'Net Carbon',
      baseline: `${base.carbonKG.toFixed(2)} kg`,
      optimized: `${active.carbonKG.toFixed(2)} kg`,
      delta: active.carbonKG - base.carbonKG,
      deltaPct: base.carbonKG !== 0 ? ((active.carbonKG - base.carbonKG) / base.carbonKG) * 100 : 0,
      unit: 'kg',
      lowerIsBetter: true,
      annual: `${active.annualizedCarbonKG.toFixed(0)} kg/yr ${planLabel} vs ${base.annualizedCarbonKG.toFixed(0)} kg/yr baseline`,
    },
    {
      title: 'Peak-Hour Import (16-21)',
      baseline: `${base.peakImportKW.toFixed(2)} kW`,
      optimized: `${active.peakImportKW.toFixed(2)} kW`,
      delta: active.peakImportKW - base.peakImportKW,
      deltaPct: base.peakImportKW !== 0 ? ((active.peakImportKW - base.peakImportKW) / base.peakImportKW) * 100 : 0,
      unit: 'kW',
      lowerIsBetter: true,
      annual: 'Max grid draw during the 4 PM to 9 PM peak window',
    },
    {
      title: 'On-Peak kWh Shifted',
      baseline: `${base.onPeakImportKWh.toFixed(2)} kWh on-peak`,
      optimized: `${onPeakShifted.toFixed(2)} kWh`,
      delta: onPeakShifted,
      deltaPct: base.onPeakImportKWh !== 0 ? (onPeakShifted / base.onPeakImportKWh) * 100 : 0,
      unit: 'kWh',
      lowerIsBetter: false,
      annual: `On-peak import ${base.onPeakImportKWh.toFixed(2)} -> ${active.onPeakImportKWh.toFixed(2)} kWh (16:00-21:00)`,
    },
    {
      title: 'Solar Self-Consumption',
      baseline: `${base.solarSelfConsumptionPct.toFixed(1)}%`,
      optimized: `${active.solarSelfConsumptionPct.toFixed(1)}%`,
      delta: active.solarSelfConsumptionPct - base.solarSelfConsumptionPct,
      deltaPct: base.solarSelfConsumptionPct !== 0 ? ((active.solarSelfConsumptionPct - base.solarSelfConsumptionPct) / base.solarSelfConsumptionPct) * 100 : 0,
      unit: '%',
      lowerIsBetter: false,
      annual: 'Share of rooftop solar used on-site instead of exported',
    },
  ];

  for (const card of cards) {
    const isGood = card.lowerIsBetter ? card.delta < -1e-9 : card.delta > 1e-9;
    const isBad = card.lowerIsBetter ? card.delta > 1e-9 : card.delta < -1e-9;
    const deltaClass = isGood ? 'good' : isBad ? 'bad' : 'neutral';
    const pctSign = card.deltaPct > 0 ? '+' : '';

    let deltaText;
    if (card.unit === '$') {
      const sign = card.delta < 0 ? '-' : '+';
      deltaText = `${sign}$${Math.abs(card.delta).toFixed(2)}`;
    } else if (card.unit === '%') {
      const sign = card.delta > 0 ? '+' : '';
      deltaText = `${sign}${card.delta.toFixed(1)} pp`;
    } else {
      const sign = card.delta > 0 ? '+' : '';
      deltaText = `${sign}${card.delta.toFixed(2)} ${card.unit}`;
    }

    const cardEl = el('div', { className: 'telemetry-card' }, [
      el('h3', { textContent: card.title }),
      el('div', { className: 'telemetry-values' }, [
        el('span', { className: 'telemetry-baseline', textContent: card.baseline }),
        el('span', { className: 'telemetry-arrow', textContent: '->' }),
        el('span', { className: 'telemetry-optimized', textContent: card.optimized }),
      ]),
      el('span', {
        className: `telemetry-delta ${deltaClass}`,
        textContent: `${deltaText} (${pctSign}${card.deltaPct.toFixed(1)}%)`,
      }),
      el('p', { className: 'telemetry-annual', textContent: card.annual }),
    ]);
    container.appendChild(cardEl);
  }
}

// ---------------------------------------------------------------------------
// Storage & Shifting Attribution Comparator
// ---------------------------------------------------------------------------
function renderAttributionComparator() {
  const svg = $('attribution-chart');
  const cardsContainer = $('attribution-cards');
  if (!svg || !cardsContainer || !state.attributionResult) return;

  svg.innerHTML = '';
  cardsContainer.innerHTML = '';

  const result = state.attributionResult;
  const { baseline, tiers } = result;

  // -------------------------------------------------------------------------
  // SVG bar chart: daily bill across baseline + 3 storage tiers
  // -------------------------------------------------------------------------
  const W = 960;
  const H = 300;
  const padL = 64;
  const padR = 24;
  const padT = 48;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const data = [
    { label: 'Baseline', sublabel: 'Unoptimized', billUSD: baseline.billUSD, carbonKG: baseline.carbonKG, fill: 'var(--danger)' },
    { label: tiers[0].label, sublabel: tiers[0].sublabel, billUSD: tiers[0].billUSD, carbonKG: tiers[0].carbonKG, fill: 'var(--accent)' },
    { label: tiers[1].label, sublabel: tiers[1].sublabel, billUSD: tiers[1].billUSD, carbonKG: tiers[1].carbonKG, fill: 'var(--battery)' },
    { label: tiers[2].label, sublabel: tiers[2].sublabel, billUSD: tiers[2].billUSD, carbonKG: tiers[2].carbonKG, fill: 'var(--success)' },
  ];

  const maxBill = Math.max(...data.map((d) => d.billUSD)) * 1.15;
  const barSlotW = plotW / data.length;
  const barW = Math.min(barSlotW * 0.6, 120);

  // Y-axis gridlines + tick labels
  const yTicks = [0, maxBill / 2, maxBill];
  for (const tick of yTicks) {
    const ty = padT + plotH - (tick / maxBill) * plotH;
    if (tick > 0) {
      svg.appendChild(
        svgEl('line', {
          x1: padL,
          y1: ty,
          x2: W - padR,
          y2: ty,
          stroke: 'var(--border)',
          'stroke-width': 1,
          'stroke-dasharray': '2 4',
          opacity: 0.6,
        })
      );
    }
    const label = svgEl('text', {
      x: padL - 6,
      y: ty + 3,
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = `$${tick.toFixed(2)}`;
    svg.appendChild(label);
  }

  // Bars
  for (let i = 0; i < data.length; i++) {
    const d = data[i];
    const cx = padL + i * barSlotW + barSlotW / 2;
    const barH = (d.billUSD / maxBill) * plotH;
    const x = cx - barW / 2;
    const y = padT + plotH - barH;

    svg.appendChild(
      svgEl('rect', {
        x,
        y,
        width: barW,
        height: barH,
        fill: d.fill,
        opacity: 0.85,
        rx: 4,
      })
    );

    // Bill value label above bar
    const valueLabel = svgEl('text', {
      x: cx,
      y: y - 18,
      'text-anchor': 'middle',
      'font-size': '13',
      'font-weight': '700',
      fill: 'var(--text)',
    });
    valueLabel.textContent = formatUSD(d.billUSD);
    svg.appendChild(valueLabel);

    // Carbon label directly below bill label above bar (uses theme-safe muted text >= 4.5:1)
    const carbonLabel = svgEl('text', {
      x: cx,
      y: y - 5,
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'var(--text-muted)',
      'font-weight': '600',
    });
    carbonLabel.textContent = formatKG(d.carbonKG);
    svg.appendChild(carbonLabel);

    // Tier label below bar
    const nameLabel = svgEl('text', {
      x: cx,
      y: H - padB + 18,
      'text-anchor': 'middle',
      'font-size': '11',
      'font-weight': '600',
      fill: 'var(--text-secondary)',
    });
    nameLabel.textContent = d.label;
    svg.appendChild(nameLabel);

    // Sublabel below name
    const subLabel = svgEl('text', {
      x: cx,
      y: H - padB + 32,
      'text-anchor': 'middle',
      'font-size': '9',
      fill: 'var(--text-muted)',
    });
    subLabel.textContent = d.sublabel;
    svg.appendChild(subLabel);
  }

  // Axis label
  const axisLabel = svgEl('text', {
    x: 14,
    y: padT + plotH / 2,
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'var(--text-muted)',
    transform: `rotate(-90 14 ${padT + plotH / 2})`,
  });
  axisLabel.textContent = 'Daily Bill';
  svg.appendChild(axisLabel);

  // -------------------------------------------------------------------------
  // Attribution cards: 3 cards separating shifting vs battery savings
  // -------------------------------------------------------------------------
  const cards = buildAttributionCards(result);

  for (const card of cards) {
    const isZero = Math.abs(card.billSavingsUSD) < 0.005 && Math.abs(card.carbonSavingsKG) < 0.005;
    const valueClass = isZero ? 'attribution-saving-value neutral' : 'attribution-saving-value';

    const cardEl = el('div', { className: 'attribution-card' }, [
      el('h3', { textContent: card.title }),
      el('p', { className: 'attribution-card-subtitle', textContent: card.subtitle }),
      el('div', { className: 'attribution-card-savings' }, [
        el('div', { className: 'attribution-saving-row' }, [
          el('span', { className: 'attribution-saving-label', textContent: 'Bill savings' }),
          el('span', { className: valueClass, textContent: `${card.billLabel}/day` }),
        ]),
        el('div', { className: 'attribution-saving-row' }, [
          el('span', { className: 'attribution-saving-label', textContent: 'CO2 savings' }),
          el('span', { className: valueClass, textContent: `${card.carbonLabel}/day` }),
        ]),
      ]),
      el('p', { className: 'attribution-card-annual', textContent: `${card.annualizedBillLabel} · ${card.annualizedCarbonLabel}` }),
      el('p', { className: 'attribution-card-detail', textContent: card.detailLabel }),
    ]);
    cardsContainer.appendChild(cardEl);
  }
}

// ---------------------------------------------------------------------------
// Bill vs Carbon Pareto Frontier Explorer
// ---------------------------------------------------------------------------
function renderParetoExplorer() {
  const svg = $('pareto-chart');
  const buttonsContainer = $('pareto-preset-buttons');
  const tableContainer = $('pareto-table');
  if (!svg || !buttonsContainer || !tableContainer || !state.paretoResult) return;

  svg.innerHTML = '';
  buttonsContainer.innerHTML = '';
  tableContainer.innerHTML = '';

  const result = state.paretoResult;
  const { baseline, points } = result;

  // Determine the active point: the sweep point whose lambda matches state.lambda
  const activeLambda = state.lambda;
  let activePointId = null;
  for (const p of points) {
    if (Math.abs(p.lambda - activeLambda) < 1e-9) {
      activePointId = p.id;
      break;
    }
  }

  // -------------------------------------------------------------------------
  // SVG scatter/curve chart: Daily Bill ($) on X, Daily Carbon (kg) on Y
  // -------------------------------------------------------------------------
  const W = 960;
  const H = 400;
  const padL = 72;
  const padR = 32;
  const padT = 48;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  // Include baseline in the domain so the chart shows the full picture
  const allBills = [baseline.billUSD, ...points.map((p) => p.billUSD)];
  const allCarbons = [baseline.carbonKG, ...points.map((p) => p.carbonKG)];
  const minBill = Math.min(...allBills);
  const maxBill = Math.max(...allBills);
  const minCarbon = Math.min(...allCarbons);
  const maxCarbon = Math.max(...allCarbons);
  const billRange = maxBill - minBill || 1;
  const carbonRange = maxCarbon - minCarbon || 1;
  const billPad = billRange * 0.12;
  const carbonPad = carbonRange * 0.12;
  const domainMinBill = minBill - billPad;
  const domainMaxBill = maxBill + billPad;
  const domainMinCarbon = minCarbon - carbonPad;
  const domainMaxCarbon = maxCarbon + carbonPad;

  function xScale(bill) {
    return padL + ((bill - domainMinBill) / (domainMaxBill - domainMinBill)) * plotW;
  }
  function yScale(carbon) {
    return padT + plotH - ((carbon - domainMinCarbon) / (domainMaxCarbon - domainMinCarbon)) * plotH;
  }

  // Gridlines + axis ticks
  const xTicks = 5;
  for (let i = 0; i <= xTicks; i++) {
    const val = domainMinBill + (i / xTicks) * (domainMaxBill - domainMinBill);
    const tx = xScale(val);
    svg.appendChild(
      svgEl('line', {
        x1: tx,
        y1: padT,
        x2: tx,
        y2: padT + plotH,
        stroke: 'var(--border)',
        'stroke-width': 1,
        'stroke-dasharray': '2 4',
        opacity: 0.5,
      })
    );
    const label = svgEl('text', {
      x: tx,
      y: H - padB + 18,
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = `$${val.toFixed(2)}`;
    svg.appendChild(label);
  }

  const yTicks = 5;
  for (let i = 0; i <= yTicks; i++) {
    const val = domainMinCarbon + (i / yTicks) * (domainMaxCarbon - domainMinCarbon);
    const ty = yScale(val);
    svg.appendChild(
      svgEl('line', {
        x1: padL,
        y1: ty,
        x2: W - padR,
        y2: ty,
        stroke: 'var(--border)',
        'stroke-width': 1,
        'stroke-dasharray': '2 4',
        opacity: 0.5,
      })
    );
    const label = svgEl('text', {
      x: padL - 6,
      y: ty + 3,
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = `${val.toFixed(1)} kg`;
    svg.appendChild(label);
  }

  // Axis labels
  const xAxisLabel = svgEl('text', {
    x: padL + plotW / 2,
    y: H - 8,
    'text-anchor': 'middle',
    'font-size': '11',
    'font-weight': '600',
    fill: 'var(--text-secondary)',
  });
  xAxisLabel.textContent = 'Daily Bill ($)';
  svg.appendChild(xAxisLabel);

  const yAxisLabel = svgEl('text', {
    x: 16,
    y: padT + plotH / 2,
    'text-anchor': 'middle',
    'font-size': '11',
    'font-weight': '600',
    fill: 'var(--text-secondary)',
    transform: `rotate(-90 16 ${padT + plotH / 2})`,
  });
  yAxisLabel.textContent = 'Daily Carbon (kg CO2)';
  svg.appendChild(yAxisLabel);

  // Baseline reference point (hollow diamond)
  const bx = xScale(baseline.billUSD);
  const by = yScale(baseline.carbonKG);
  svg.appendChild(
    svgEl('rect', {
      x: bx - 6,
      y: by - 6,
      width: 12,
      height: 12,
      fill: 'none',
      stroke: 'var(--danger)',
      'stroke-width': 2,
      transform: `rotate(45 ${bx} ${by})`,
    })
  );
  const baselineLabel = svgEl('text', {
    x: bx,
    y: by - 12,
    'text-anchor': 'middle',
    'font-size': '10',
    'font-weight': '600',
    fill: 'var(--danger)',
  });
  baselineLabel.textContent = 'Baseline';
  svg.appendChild(baselineLabel);

  // Pareto frontier curve (polyline through the 5 sweep points, sorted by bill)
  const sortedPoints = [...points].sort((a, b) => a.billUSD - b.billUSD);
  const curvePoints = sortedPoints.map((p) => `${xScale(p.billUSD)},${yScale(p.carbonKG)}`);
  svg.appendChild(
    svgEl('polyline', {
      points: curvePoints.join(' '),
      fill: 'none',
      stroke: 'var(--accent)',
      'stroke-width': 2,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
      'stroke-dasharray': '5 3',
      opacity: 0.7,
    })
  );

  // Sweep points as circles, active point highlighted. Points whose schedule
  // is byte-identical to an earlier sweep point (duplicateOfId) render with
  // reduced opacity and a dashed stroke so stacked overlaps are visibly
  // explained rather than looking like a rendering bug. Points where the
  // optimizer left a block appliance unscheduled render with an amber dashed
  // stroke so the disclosed scheduling gap is visible on the chart.
  for (const p of points) {
    const cx = xScale(p.billUSD);
    const cy = yScale(p.carbonKG);
    const isActive = p.id === activePointId;
    const isDuplicate = Boolean(p.duplicateOfId);
    const hasUnplaced = p.unplacedApplianceIds && p.unplacedApplianceIds.length > 0;
    const radius = isActive ? 9 : 6;

    svg.appendChild(
      svgEl('circle', {
        cx,
        cy,
        r: radius,
        fill: isActive ? 'var(--accent)' : 'var(--bg-elevated)',
        stroke: hasUnplaced && !isActive ? 'var(--warning)' : isActive ? 'var(--accent)' : 'var(--border-strong)',
        'stroke-width': isActive ? 3 : 2,
        'stroke-dasharray': (isDuplicate || hasUnplaced) && !isActive ? '3 2' : 'none',
        opacity: isDuplicate && !isActive ? 0.45 : 1,
      })
    );

    // Point label
    const label = svgEl('text', {
      x: cx,
      y: cy - radius - 6,
      'text-anchor': 'middle',
      'font-size': isActive ? '11' : '9',
      'font-weight': isActive ? '700' : '600',
      fill: isActive ? 'var(--text)' : 'var(--text-muted)',
    });
    label.textContent = p.lambdaLabel;
    svg.appendChild(label);
  }

  // -------------------------------------------------------------------------
  // Preset buttons: 5 clickable >=44x44px buttons that set the lambda slider
  // -------------------------------------------------------------------------
  for (const w of PARETO_WEIGHTS) {
    const isActive = Math.abs(w.lambda - activeLambda) < 1e-9;
    const btn = el('button', {
      className: 'pareto-preset-btn' + (isActive ? ' active' : ''),
      'data-lambda': String(w.lambda),
      textContent: w.shortLabel,
      title: `${w.label} (carbon weight ${w.lambda.toFixed(2)})`,
    });
    btn.addEventListener('click', () => {
      state.lambda = w.lambda;
      state.placements = null;
      const lambdaSlider = $('lambda-slider');
      if (lambdaSlider) lambdaSlider.value = String(w.lambda);
      const lambdaValue = $('lambda-value');
      if (lambdaValue) lambdaValue.textContent = w.lambda.toFixed(2);
      recomputeAll();
    });
    buttonsContainer.appendChild(btn);
  }

  // -------------------------------------------------------------------------
  // Summary table with exact numbers + marginal abatement cost per point
  // -------------------------------------------------------------------------
  const rows = buildParetoSummaryRows(result);
  const table = el('table', { className: 'pareto-table' });
  const thead = el('thead');
  const headRow = el('tr');
  for (const h of ['Carbon Weight', 'Daily Bill', 'Daily CO2', 'Bill Saved', 'CO2 Avoided', 'Marginal Abatement Cost']) {
    headRow.appendChild(el('th', { textContent: h }));
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  for (const row of rows) {
    const tr = el('tr', { className: row.id === activePointId ? 'pareto-active-row' : '' });
    tr.appendChild(el('td', { textContent: `${row.label} (${row.lambdaLabel})` }));
    tr.appendChild(el('td', { textContent: row.billLabel }));
    tr.appendChild(el('td', { textContent: row.carbonLabel }));
    tr.appendChild(el('td', { textContent: row.billSavingsLabel }));
    tr.appendChild(el('td', { textContent: row.carbonSavingsLabel }));
    const macClass = row.isCoBenefit ? 'pareto-mac-cobenefit' : row.macLabel.includes('$') ? 'pareto-mac-cost' : 'pareto-mac-none';
    let macText = row.macLabel;
    if (row.duplicateOfId) macText += ' (' + row.scheduleNote + ')';
    if (row.unplacedLabel) macText += ' (' + row.unplacedLabel + ')';
    tr.appendChild(el('td', { className: macClass, textContent: macText }));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  tableContainer.appendChild(table);
}

// ---------------------------------------------------------------------------
// Winter Peak-Demand & Grid-Event Resilience Simulator
// ---------------------------------------------------------------------------
function renderResilienceSimulator() {
  const svg = $('resilience-chart');
  const buttonsContainer = $('resilience-scenario-buttons');
  const tableContainer = $('resilience-table');
  const descEl = $('resilience-scenario-desc');
  const disclosureEl = $('resilience-disclosure');
  if (!svg || !buttonsContainer || !tableContainer || !state.resilienceResult) return;

  svg.innerHTML = '';
  buttonsContainer.innerHTML = '';
  tableContainer.innerHTML = '';

  const result = state.resilienceResult;
  const { scenario, strategies, deltas, disclosure } = result;

  // Scenario description and disclosure
  if (descEl) descEl.textContent = scenario.description;
  if (disclosureEl) disclosureEl.textContent = disclosure;

  // -------------------------------------------------------------------------
  // Scenario quick-select buttons (44px minimum touch targets)
  // -------------------------------------------------------------------------
  for (const id of RESILIENCE_SCENARIO_ORDER) {
    const sc = RESILIENCE_SCENARIOS.find((s) => s.id === id);
    if (!sc) continue;
    const isActive = id === state.resilienceScenarioId;
    const btn = el('button', {
      className: 'resilience-scenario-btn' + (isActive ? ' active' : ''),
      'data-scenario': id,
      textContent: sc.shortLabel,
      title: sc.name + ': ' + sc.description,
    });
    btn.addEventListener('click', () => {
      state.resilienceScenarioId = id;
      recomputeAll();
    });
    buttonsContainer.appendChild(btn);
  }

  // -------------------------------------------------------------------------
  // SVG line chart: grid import kW across 24h for all 3 strategies.
  // Event window shaded. Pure createElementNS, theme-safe CSS tokens.
  // -------------------------------------------------------------------------
  const W = 960;
  const H = 340;
  const padL = 56;
  const padR = 24;
  const padT = 48;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const barW = plotW / 24;

  // Find max import across all strategies for Y scale
  let maxImport = 1;
  for (const key of ['baseline', 'shifted', 'reserve']) {
    for (const r of strategies[key].rows) {
      if (r.gridImportKW > maxImport) maxImport = r.gridImportKW;
    }
  }
  maxImport *= 1.15;

  function yScale(kw) {
    return padT + plotH - (kw / maxImport) * plotH;
  }
  function xCenter(h) {
    return padL + h * barW + barW / 2;
  }

  // Y-axis gridlines + tick labels
  const yTicks = [0, maxImport / 2, maxImport];
  for (const tick of yTicks) {
    const ty = yScale(tick);
    if (tick > 0) {
      svg.appendChild(
        svgEl('line', {
          x1: padL,
          y1: ty,
          x2: W - padR,
          y2: ty,
          stroke: 'var(--border)',
          'stroke-width': 1,
          'stroke-dasharray': '2 4',
          opacity: 0.6,
        })
      );
    }
    const label = svgEl('text', {
      x: padL - 6,
      y: ty + 3,
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = tick.toFixed(1) + ' kW';
    svg.appendChild(label);
  }

  // Event window shading
  const eventX = padL + scenario.startHour * barW;
  const eventW = (scenario.endHour - scenario.startHour) * barW;
  svg.appendChild(
    svgEl('rect', {
      x: eventX,
      y: padT,
      width: eventW,
      height: plotH,
      fill: 'var(--peak-zone)',
      stroke: 'var(--peak-zone-border)',
      'stroke-dasharray': '4 3',
      rx: 4,
    })
  );
  const eventLabel = svgEl('text', {
    x: eventX + eventW / 2,
    y: padT + 14,
    'text-anchor': 'middle',
    'font-size': '11',
    'font-weight': '700',
    fill: 'var(--danger)',
  });
  eventLabel.textContent = 'EVENT ' + scenario.windowLabel;
  svg.appendChild(eventLabel);

  // Grid cap line (if scenario has one)
  if (scenario.gridCapKW !== null) {
    const capY = yScale(scenario.gridCapKW);
    svg.appendChild(
      svgEl('line', {
        x1: eventX,
        y1: capY,
        x2: eventX + eventW,
        y2: capY,
        stroke: 'var(--danger)',
        'stroke-width': 2,
        'stroke-dasharray': '6 3',
      })
    );
    const capLabel = svgEl('text', {
      x: eventX + eventW + 6,
      y: capY + 3,
      'text-anchor': 'start',
      'font-size': '10',
      'font-weight': '600',
      fill: 'var(--danger)',
    });
    capLabel.textContent = 'cap ' + scenario.gridCapKW.toFixed(1) + ' kW';
    svg.appendChild(capLabel);
  }

  // Three strategy lines
  const strategyStyles = [
    { key: 'baseline', color: 'var(--danger)', width: 2.5, dash: '' },
    { key: 'shifted', color: 'var(--accent)', width: 2.5, dash: '' },
    { key: 'reserve', color: 'var(--success)', width: 3, dash: '' },
  ];

  for (const style of strategyStyles) {
    const rows = strategies[style.key].rows;
    const points = [];
    for (let h = 0; h < 24; h++) {
      points.push(xCenter(h) + ',' + yScale(rows[h].gridImportKW));
    }
    const attrs = {
      points: points.join(' '),
      fill: 'none',
      stroke: style.color,
      'stroke-width': style.width,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    };
    if (style.dash) attrs['stroke-dasharray'] = style.dash;
    svg.appendChild(svgEl('polyline', attrs));

    // Data dots at each hour
    for (let h = 0; h < 24; h++) {
      svg.appendChild(
        svgEl('circle', {
          cx: xCenter(h),
          cy: yScale(rows[h].gridImportKW),
          r: 2.5,
          fill: style.color,
        })
      );
    }
  }

  // Hour labels
  for (let h = 0; h < 24; h += 2) {
    const label = svgEl('text', {
      x: xCenter(h),
      y: H - padB + 18,
      'text-anchor': 'middle',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = String(h).padStart(2, '0');
    svg.appendChild(label);
  }

  // Axis label
  const yAxisLabel = svgEl('text', {
    x: 14,
    y: padT + plotH / 2,
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'var(--text-muted)',
    transform: 'rotate(-90 14 ' + (padT + plotH / 2) + ')',
  });
  yAxisLabel.textContent = 'Grid Import kW';
  svg.appendChild(yAxisLabel);

  // Legend
  const legendY = 20;
  const legendItems = [
    { color: 'var(--danger)', label: 'Baseline Unshifted', x: padL },
    { color: 'var(--accent)', label: 'WattWindow Shifted', x: padL + 200 },
    { color: 'var(--success)', label: 'Shifted + Battery Reserve', x: padL + 400 },
  ];
  for (const item of legendItems) {
    svg.appendChild(svgEl('rect', { x: item.x, y: legendY - 8, width: 12, height: 3, fill: item.color, rx: 1 }));
    const t = svgEl('text', { x: item.x + 16, y: legendY - 3, 'font-size': '10', fill: 'var(--text-muted)' });
    t.textContent = item.label;
    svg.appendChild(t);
  }

  // -------------------------------------------------------------------------
  // Comparison table with exact metrics and deltas
  // -------------------------------------------------------------------------
  const rows = buildResilienceSummaryRows(result);
  const table = el('table', { className: 'resilience-table' });
  const thead = el('thead');
  const headRow = el('tr');
  const headers = ['Strategy', 'Peak kW', 'Event kWh', 'Event Cost', 'Event CO2', 'Unserved', 'Peak Clip', 'kWh Shed', 'Bill Avoided', 'CO2 Avoided'];
  for (const h of headers) {
    headRow.appendChild(el('th', { textContent: h }));
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  for (const row of rows) {
    const tr = el('tr', { className: 'resilience-row-' + row.id });
    tr.appendChild(el('td', { textContent: row.label }));
    tr.appendChild(el('td', { textContent: row.peakKWLabel }));
    tr.appendChild(el('td', { textContent: row.eventKWhLabel }));
    tr.appendChild(el('td', { textContent: row.eventCostLabel }));
    tr.appendChild(el('td', { textContent: row.eventCarbonLabel }));
    const unservedTd = el('td', { textContent: row.unservedLabel });
    if (row.unservedLabel !== 'none') unservedTd.className = 'resilience-unserved';
    tr.appendChild(unservedTd);
    if (row.deltaPeakLabel) {
      const dc = row.deltaClasses;
      tr.appendChild(el('td', { className: dc.peak, textContent: row.deltaPeakLabel }));
      tr.appendChild(el('td', { className: dc.kWh, textContent: row.deltaKWhLabel }));
      tr.appendChild(el('td', { className: dc.cost, textContent: row.deltaCostLabel }));
      tr.appendChild(el('td', { className: dc.carbon, textContent: row.deltaCarbonLabel }));
    } else {
      for (let i = 0; i < 4; i++) tr.appendChild(el('td', { textContent: '...' }));
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  tableContainer.appendChild(table);
}

// ---------------------------------------------------------------------------
// Grid Shock and Outage Comparator
// ---------------------------------------------------------------------------
// Reads state.shockResult and draws only this panel. Choosing a shock or
// opening its schedule never touches state.placements, state.dataset or the
// reproducibility hash.
const shockNarrow = window.matchMedia('(max-width: 640px)');

function renderShockComparator() {
  const cardsEl = $('shock-cards');
  const buttonsEl = $('shock-buttons');
  if (!cardsEl || !buttonsEl || !state.shockResult) return;

  // Buttons are rebuilt below, so remember which one had keyboard focus.
  const focused = document.activeElement ? document.activeElement.getAttribute('data-shock-key') : null;

  const { events, disclosure } = state.shockResult;
  const selected = events.find((e) => e.id === state.shockId);
  const maxBill = Math.max(...events.map((e) => Math.max(e.naive.billUSD, e.replan.billUSD)), 0.01);

  cardsEl.innerHTML = '';
  for (const event of events) cardsEl.appendChild(buildShockCard(event, maxBill));

  buttonsEl.innerHTML = '';
  for (const event of events) {
    const active = event.id === state.shockId;
    const btn = el('button', {
      type: 'button',
      className: 'shock-btn' + (active ? ' active' : ''),
      'data-shock': event.id,
      'data-shock-key': 'select-' + event.id,
      'aria-pressed': String(active),
      textContent: event.name,
    });
    btn.addEventListener('click', () => {
      state.shockId = event.id;
      renderShockComparator();
    });
    buttonsEl.appendChild(btn);
  }

  renderShockChart(selected);
  renderShockSurvival(selected);
  renderShockSchedule(selected);
  $('shock-disclosure').textContent = disclosure;

  if (focused) {
    const again = document.querySelector('[data-shock-key="' + focused + '"]');
    if (again) again.focus({ preventScroll: true });
  }
}

function buildShockCard(event, maxBill) {
  const bar = (label, value, tone) =>
    el('div', { className: 'shock-bar-row' }, [
      el('span', { className: 'shock-bar-label', textContent: label }),
      el('span', { className: 'shock-bar-track' }, [
        el('span', {
          className: 'shock-bar-fill ' + tone,
          style: 'width:' + ((Math.max(0, value) / maxBill) * 100).toFixed(2) + '%',
        }),
      ]),
      el('span', { className: 'shock-bar-value', textContent: formatMoney(value) }),
    ]);

  // Unusual slider prices (evening cheaper than night) can make naive cheaper.
  const worse = event.savingsProtectedUSD <= -0.005;
  const metrics = [
    [worse ? 'Extra cost vs naive' : 'Savings protected', formatMoney(Math.abs(event.savingsProtectedUSD)), 'savings'],
  ];
  if (event.gridDown) {
    const dark = (o) => (o.blockedKWh + o.criticalUnservedKWh).toFixed(2);
    metrics.push(
      ['Load cut off, naive', dark(event.naive.outage) + ' kWh', 'dark-naive'],
      ['Load cut off, re-planned', dark(event.replan.outage) + ' kWh', 'dark-replan'],
      ['Critical load on, naive', formatDuration(event.naive.outage.survivalHours) + ' of ' + formatDuration(event.naive.outage.outageHours), 'survival-naive'],
      ['Critical load on, re-planned', formatDuration(event.replan.outage.survivalHours) + ' of ' + formatDuration(event.replan.outage.outageHours), 'survival-replan']
    );
  } else {
    metrics.push(
      ['Peak grid energy shaved', event.peakShavedKWh.toFixed(2) + ' kWh', 'shaved-kwh'],
      ['Peak grid power shaved', event.peakShavedKW.toFixed(2) + ' kW', 'shaved-kw'],
      ['Solar used at home', event.replan.solarUsedKWh.toFixed(2) + ' kWh', 'solar']
    );
  }
  metrics.push(['Carbon vs naive', formatSigned(event.carbonDeltaKG, 'kg CO2'), 'carbon']);

  const list = el('dl', { className: 'shock-metrics' + (worse ? ' worse' : '') });
  for (const [label, value, key] of metrics) {
    list.appendChild(
      el('div', { className: 'shock-metric' }, [
        el('dt', { textContent: label }),
        el('dd', { 'data-metric': key, textContent: value }),
      ])
    );
  }

  const open = state.shockInspect && event.id === state.shockId;
  const inspect = el('button', {
    type: 'button',
    className: 'btn btn-secondary shock-inspect',
    'data-shock': event.id,
    'data-shock-key': 'inspect-' + event.id,
    'aria-expanded': String(open),
    'aria-controls': 'shock-schedule',
    'aria-label': (open ? 'Hide' : 'Inspect') + ' schedule for ' + event.name,
    textContent: open ? 'Hide Schedule' : event.id === 'normal' ? 'Inspect Schedule' : 'Inspect Shock Schedule',
  });
  inspect.addEventListener('click', () => {
    state.shockInspect = !open;
    state.shockId = event.id;
    renderShockComparator();
    if (state.shockInspect) $('shock-schedule').scrollIntoView({ block: 'nearest' });
  });

  return el('article', { className: 'shock-card' + (event.id === state.shockId ? ' active' : ''), 'data-shock-card': event.id }, [
    el('h3', { textContent: event.name }),
    bar('Naive', event.naive.billUSD, 'naive'),
    bar('Re-planned', event.replan.billUSD, 'replan'),
    list,
    el('p', { className: 'shock-note', textContent: event.summary + ' ' + describeReplan(event) }),
    event.unscheduled.length
      ? el('p', {
          className: 'shock-warning',
          textContent: 'Not scheduled at this carbon weight: ' + event.unscheduled.join(', ') + '. This bill leaves that energy out.',
        })
      : null,
    inspect,
  ]);
}

// Two lanes on one 24-hour axis: load the plan moves (vs naive) and the signal
// that makes this event different (price, solar or battery charge).
function renderShockChart(event) {
  const svg = $('shock-chart');
  svg.innerHTML = '';
  const narrow = shockNarrow.matches;
  const W = narrow ? 360 : 960;
  const H = 330;
  const font = narrow ? 11 : 12;
  const padL = narrow ? 34 : 48;
  const padR = 8;
  const colW = (W - padL - padR) / 24;
  const x = (h) => padL + h * colW;
  svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);

  const text = (tx, ty, value, attrs = {}) => {
    const t = svgEl('text', { x: tx, y: ty, 'font-size': font, fill: 'var(--text-secondary)', ...attrs });
    t.textContent = value;
    svg.appendChild(t);
  };
  const line = (x1, y1, x2, y2, attrs = {}) =>
    svg.appendChild(svgEl('line', { x1, y1, x2, y2, stroke: 'var(--border)', 'stroke-width': 1, ...attrs }));

  if (event.startHour !== null) {
    svg.appendChild(
      svgEl('rect', {
        x: x(event.startHour),
        y: 26,
        width: (event.endHour - event.startHour) * colW,
        height: 276,
        fill: 'var(--peak-zone)',
        stroke: 'var(--peak-zone-border)',
      })
    );
  }

  // Lane 1: load added or removed each hour.
  const top = 34;
  const laneH = 132;
  const up = Math.max(0.5, ...event.loadShiftKW);
  const down = Math.max(0.5, ...event.loadShiftKW.map((v) => -v));
  const perKW = laneH / (up + down);
  const zero = top + up * perKW;
  text(padL, 16, narrow ? 'Load moved vs naive (kW)' : 'Load moved by the plan, compared with naive (kW)', { 'font-weight': 700, fill: 'var(--text)' });
  text(padL - 5, top + 8, '+' + up.toFixed(1), { 'text-anchor': 'end' });
  text(padL - 5, top + laneH, '-' + down.toFixed(1), { 'text-anchor': 'end' });
  event.loadShiftKW.forEach((v, h) => {
    if (Math.abs(v) < 1e-6) return;
    svg.appendChild(
      svgEl('rect', {
        class: 'shock-shift-bar',
        x: x(h) + 1,
        y: v > 0 ? zero - v * perKW : zero,
        width: colW - 2,
        height: Math.abs(v) * perKW,
        fill: v > 0 ? 'var(--accent)' : 'var(--danger)',
      })
    );
  });
  line(padL, zero, W - padR, zero);

  // Lane 2: what changed on the day.
  const top2 = 206;
  const lane2H = 92;
  const step = (values) => values.map((v, h) => [[h, v], [h + 1, v]]).flat();
  const battery = (house) => {
    const cap = state.dataset.battery.capacityKWh;
    const points = [[0, (state.dataset.battery.initialSocPct / 100) * cap]];
    for (const r of house.rows) {
      const empty = house.outage.emptyAt;
      if (empty !== null && empty > r.hour && empty < r.hour + 1) points.push([empty, 0]);
      points.push([r.hour + 1, (r.batterySocPct / 100) * cap]);
    }
    return points;
  };
  let title;
  let series;
  if (event.gridDown) {
    title = 'Battery charge (kWh)';
    series = [
      { name: 'naive', color: 'var(--danger)', points: battery(event.naive), dash: '5 3' },
      { name: 're-planned', color: 'var(--success)', points: battery(event.replan) },
    ];
  } else if (event.id === 'heavy_cloud') {
    title = 'Solar (kW)';
    series = [
      { name: 'normal', color: 'var(--text-muted)', points: step(event.normalSolar), dash: '5 3' },
      { name: 'cloudy', color: 'var(--warning)', points: step(event.solar) },
    ];
  } else {
    title = 'Grid price ($/kWh)';
    series = [{ name: 'normal', color: 'var(--text-muted)', points: step(event.normalTariff), dash: event.id === 'normal' ? '' : '5 3' }];
    if (event.id !== 'normal') series.push({ name: 'flex alert', color: 'var(--danger)', points: step(event.tariff) });
  }
  const max2 = Math.max(0.01, ...series.flatMap((s) => s.points.map((p) => p[1])));
  const y2 = (v) => top2 + lane2H - (v / max2) * lane2H;
  text(padL, top2 - 10, title, { 'font-weight': 700, fill: 'var(--text)' });
  series.forEach((s, i) => {
    const lx = narrow ? 180 + i * 72 : 260 + i * 110;
    line(lx, top2 - 14, lx + 14, top2 - 14, { stroke: s.color, 'stroke-width': 3, 'stroke-dasharray': s.dash || 'none' });
    text(lx + 18, top2 - 10, s.name);
  });
  text(padL - 5, top2 + 8, max2.toFixed(max2 < 1 ? 2 : 1), { 'text-anchor': 'end' });
  text(padL - 5, top2 + lane2H, '0', { 'text-anchor': 'end' });
  for (const s of series) {
    svg.appendChild(
      svgEl('polyline', {
        points: s.points.map(([h, v]) => x(h).toFixed(1) + ',' + y2(v).toFixed(1)).join(' '),
        fill: 'none',
        stroke: s.color,
        'stroke-width': 2.5,
        'stroke-dasharray': s.dash || 'none',
        'stroke-linejoin': 'round',
      })
    );
  }
  line(padL, top2 + lane2H, W - padR, top2 + lane2H);

  const every = narrow ? 6 : 3;
  for (let h = 0; h <= 24; h += every) {
    text(x(h), H - 12, String(h).padStart(2, '0') + ':00', {
      'text-anchor': h === 0 ? 'start' : h === 24 ? 'end' : 'middle',
    });
  }

  const movedKWh = event.loadShiftKW.reduce((a, v) => a + Math.max(0, v), 0);
  svg.setAttribute(
    'aria-label',
    event.name + ': the plan moves ' + movedKWh.toFixed(2) + ' kWh of load to other hours compared with naive. Second lane shows ' +
      title.toLowerCase() + ' over 24 hours.'
  );
}

function renderShockSurvival(event) {
  const box = $('shock-survival');
  box.innerHTML = '';
  box.hidden = !event.gridDown;
  if (!event.gridDown) return;

  const { naive, keep, replan } = event;
  const end = formatClock(event.endHour);
  const house = (label, o) =>
    el('p', {}, [
      el('strong', { textContent: label + ' ' }),
      describeSurvival(o) + ' ' + o.socEndKWh.toFixed(2) + ' kWh left at ' + end + '.',
    ]);
  box.appendChild(el('h3', { textContent: 'Does the battery last?' }));
  box.appendChild(house('Naive evening, loads left on:', naive.outage));
  box.appendChild(house('Your current plan, no warning:', keep.outage));
  box.appendChild(house('Re-planned with warning:', replan.outage));

  const start = replan.outage.socStartKWh.toFixed(2);
  const list = el('ul', { className: 'shock-loads' });
  for (const s of event.survivalByLoad) {
    const pct = Math.min(100, (s.survivalHours / s.outageHours) * 100);
    const outcome = s.survives
      ? 'lasts all ' + formatDuration(s.outageHours) +
        (s.hoursLeftAfter * 60 >= 1 ? ', ' + formatDuration(s.hoursLeftAfter) + ' to spare' : ', then empty')
      : 'empty at ' + formatClock(s.emptyAt) + ', after ' + formatDuration(s.survivalHours);
    list.appendChild(
      el('li', { 'data-load': String(s.criticalKW) }, [
        el('span', { className: 'shock-load-kw', textContent: s.criticalKW.toFixed(1) + ' kW' }),
        el('span', { className: 'shock-bar-track' }, [
          el('span', { className: 'shock-bar-fill ' + (s.survives ? 'replan' : 'naive'), style: 'width:' + pct.toFixed(2) + '%' }),
        ]),
        el('span', { textContent: outcome }),
      ])
    );
  }
  box.appendChild(
    el('p', { textContent: 'The re-planned home enters the blackout with ' + start + ' kWh stored. If it keeps running a steady load of:' })
  );
  box.appendChild(list);
}

function renderShockSchedule(event) {
  const box = $('shock-schedule');
  box.innerHTML = '';
  box.hidden = !state.shockInspect;
  if (!state.shockInspect) return;

  box.appendChild(el('h3', { textContent: event.name + ' schedule' }));

  const cells = (values, max, color, current) => {
    const strip = el('div', { className: 'shock-cells', 'aria-hidden': 'true' });
    values.forEach((v, h) => {
      const dark = event.gridDown && h >= event.startHour && h < event.endHour;
      const was = current && current[h] > 1e-6;
      const cell = el('span', { className: 'shock-cell' + (dark ? ' dark' : '') + (was ? ' was' : '') });
      if (v > 1e-6) {
        cell.appendChild(
          el('span', { style: 'background:' + color + ';height:' + Math.min(100, (v / max) * 100).toFixed(1) + '%' })
        );
      }
      strip.appendChild(cell);
    });
    return strip;
  };
  const row = (name, detail, strip) =>
    el('div', { className: 'shock-schedule-row' }, [
      el('div', { className: 'shock-schedule-name' }, [el('strong', { textContent: name }), el('span', { textContent: detail })]),
      strip,
    ]);

  for (const app of state.dataset.appliances) {
    const next = event.placements[app.id];
    const now = event.currentPlacements[app.id];
    const moved = next.some((v, h) => Math.abs(v - now[h]) > 1e-6);
    const detail = moved
      ? formatRunHours(next) + ' (now ' + formatRunHours(now) + ')'
      : formatRunHours(next) + ' (no change)';
    box.appendChild(row(app.name, detail, cells(next, app.type === 'splittable' ? app.maxKW : app.powerKW, app.color, now)));
  }
  const rows = event.replan.rows;
  const importMax = Math.max(0.5, ...rows.map((r) => r.gridImportKW));
  const imported = rows.reduce((a, r) => a + r.gridImportKW, 0);
  box.appendChild(
    row('Battery', rows[23].batterySocPct.toFixed(0) + '% at midnight', cells(rows.map((r) => r.batterySocPct), 100, 'var(--battery)'))
  );
  box.appendChild(row('Grid import', imported.toFixed(2) + ' kWh', cells(rows.map((r) => r.gridImportKW), importMax, 'var(--import)')));
  box.appendChild(
    el('div', { className: 'shock-hours', 'aria-hidden': 'true' }, ['00:00', '06:00', '12:00', '18:00'].map((t) => el('span', { textContent: t })))
  );
  box.appendChild(
    el('p', { className: 'shock-preview-note' }, [
      'Preview only. Your plan above has not changed. Dashed cells show when each load runs now. Hash ',
      el('code', { textContent: event.hash }),
    ])
  );
}

// ---------------------------------------------------------------------------
// Forecast Uncertainty & Error-Budget Sensitivity Panel
// ---------------------------------------------------------------------------
function renderSensitivityPanel() {
  const svg = $('sensitivity-chart');
  const buttonsContainer = $('sensitivity-level-buttons');
  const tableContainer = $('sensitivity-table');
  const violationEl = $('sensitivity-violation-summary');
  const disclosureEl = $('sensitivity-disclosure');
  const weightNoteEl = $('sensitivity-weight-note');
  if (!svg || !buttonsContainer || !tableContainer || !state.sensitivityResult) return;

  svg.innerHTML = '';
  buttonsContainer.innerHTML = '';
  tableContainer.innerHTML = '';

  const result = state.sensitivityResult;
  const { points, disclosure } = result;

  // Prominent evaluated-weight label: the panel always states the exact
  // carbon weight the sweep ran at, including balanced-weight fallbacks.
  if (weightNoteEl) {
    weightNoteEl.textContent = result.weightNote || '';
    weightNoteEl.classList.toggle('sensitivity-weight-fallback', result.evaluatedAtUserWeight === false);
  }
  if (disclosureEl) disclosureEl.textContent = disclosure;
  // P3-1 (v10.1): surface the base-unscheduled note prominently in the
  // violation summary line so deltas vs base are transparently interpreted
  // against a degraded reference when the base plan itself drops an appliance.
  if (violationEl) {
    const violationSummary = buildSensitivityViolationSummary(result);
    violationEl.textContent = result.baseUnscheduledNote
      ? result.baseUnscheduledNote + ' ' + violationSummary
      : violationSummary;
    violationEl.classList.toggle('sensitivity-base-degraded', !!result.baseUnscheduledNote);
  }

  // -------------------------------------------------------------------------
  // Level quick-select buttons (44px minimum touch targets)
  // -------------------------------------------------------------------------
  // Buttons highlight the corresponding column in the chart and table. Since
  // all 5 levels are always computed, clicking a button scrolls/highlights
  // rather than recomputing. The active level is tracked for visual focus.
  for (const level of SENSITIVITY_LEVELS) {
    const btn = el('button', {
      className: 'sensitivity-level-btn',
      'data-level': level.id,
      textContent: level.shortLabel,
      title: level.label + ' forecast error: scales solar and carbon forecasts by ' + level.solarMultiplier.toFixed(2),
    });
    btn.addEventListener('click', () => {
      // Highlight the corresponding table row
      document.querySelectorAll('.sensitivity-level-btn').forEach((b) => {
        b.classList.toggle('active', b.getAttribute('data-level') === level.id);
      });
      document.querySelectorAll('.sensitivity-table tr').forEach((tr) => {
        tr.classList.toggle('sensitivity-row-highlight', tr.getAttribute('data-level') === level.id);
      });
    });
    buttonsContainer.appendChild(btn);
  }

  // -------------------------------------------------------------------------
  // SVG dual-line chart: bill ($) and carbon (kg) across 5 error levels.
  // Pure createElementNS, theme-safe CSS tokens.
  // -------------------------------------------------------------------------
  const W = 960;
  const H = 340;
  const padL = 56;
  const padR = 72;
  const padT = 48;
  const padB = 56;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const bills = points.map((p) => p.billUSD);
  const carbons = points.map((p) => p.carbonKG);
  const minBill = Math.min(...bills);
  const maxBill = Math.max(...bills);
  const minCarbon = Math.min(...carbons);
  const maxCarbon = Math.max(...carbons);
  const billRange = Math.max(maxBill - minBill, 0.01);
  const carbonRange = Math.max(maxCarbon - minCarbon, 0.01);
  const billPad = billRange * 0.15;
  const carbonPad = carbonRange * 0.15;

  function xCenter(i) {
    return padL + (i + 0.5) * (plotW / points.length);
  }
  function yBill(v) {
    return padT + plotH - ((v - (minBill - billPad)) / (billRange + 2 * billPad)) * plotH;
  }
  function yCarbon(v) {
    return padT + plotH - ((v - (minCarbon - carbonPad)) / (carbonRange + 2 * carbonPad)) * plotH;
  }

  // Y-axis gridlines + tick labels (bill scale, left)
  const billTicks = [minBill - billPad, (minBill + maxBill) / 2, maxBill + billPad];
  for (const tick of billTicks) {
    const ty = yBill(tick);
    svg.appendChild(
      svgEl('line', {
        x1: padL,
        y1: ty,
        x2: W - padR,
        y2: ty,
        stroke: 'var(--border)',
        'stroke-width': 1,
        'stroke-dasharray': '2 4',
        opacity: 0.6,
      })
    );
    const label = svgEl('text', {
      x: padL - 6,
      y: ty + 3,
      'text-anchor': 'end',
      'font-size': '10',
      fill: 'var(--text-muted)',
    });
    label.textContent = '$' + tick.toFixed(2);
    svg.appendChild(label);
  }

  // Carbon axis labels (right side)
  const carbonTicks = [minCarbon - carbonPad, (minCarbon + maxCarbon) / 2, maxCarbon + carbonPad];
  for (const tick of carbonTicks) {
    const ty = yCarbon(tick);
    const label = svgEl('text', {
      x: W - padR + 6,
      y: ty + 3,
      'text-anchor': 'start',
      'font-size': '10',
      fill: 'var(--carbon-text)',
    });
    label.textContent = tick.toFixed(1) + ' kg';
    svg.appendChild(label);
  }

  // Base case vertical marker
  const baseIndex = points.findIndex((p) => p.id === 'base');
  if (baseIndex >= 0) {
    const bx = xCenter(baseIndex);
    svg.appendChild(
      svgEl('line', {
        x1: bx,
        y1: padT,
        x2: bx,
        y2: padT + plotH,
        stroke: 'var(--border-strong)',
        'stroke-width': 1.5,
        'stroke-dasharray': '4 3',
        opacity: 0.5,
      })
    );
    const baseLabel = svgEl('text', {
      x: bx,
      y: padT - 8,
      'text-anchor': 'middle',
      'font-size': '10',
      'font-weight': '700',
      fill: 'var(--text-secondary)',
    });
    baseLabel.textContent = 'Base';
    svg.appendChild(baseLabel);
  }

  // Bill line (left axis, accent color)
  const billPoints = points.map((p, i) => xCenter(i) + ',' + yBill(p.billUSD));
  svg.appendChild(
    svgEl('polyline', {
      points: billPoints.join(' '),
      fill: 'none',
      stroke: 'var(--accent)',
      'stroke-width': 2.5,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
    })
  );
  for (let i = 0; i < points.length; i++) {
    svg.appendChild(
      svgEl('circle', {
        cx: xCenter(i),
        cy: yBill(points[i].billUSD),
        r: points[i].id === 'base' ? 6 : 4,
        fill: 'var(--accent)',
      })
    );
  }

  // Carbon line (right axis, carbon color)
  const carbonPoints = points.map((p, i) => xCenter(i) + ',' + yCarbon(p.carbonKG));
  svg.appendChild(
    svgEl('polyline', {
      points: carbonPoints.join(' '),
      fill: 'none',
      stroke: 'var(--carbon)',
      'stroke-width': 2.5,
      'stroke-linejoin': 'round',
      'stroke-linecap': 'round',
      'stroke-dasharray': '6 3',
    })
  );
  for (let i = 0; i < points.length; i++) {
    svg.appendChild(
      svgEl('circle', {
        cx: xCenter(i),
        cy: yCarbon(points[i].carbonKG),
        r: points[i].id === 'base' ? 6 : 4,
        fill: 'var(--carbon)',
      })
    );
  }

  // X-axis labels (error levels)
  for (let i = 0; i < points.length; i++) {
    const label = svgEl('text', {
      x: xCenter(i),
      y: H - padB + 18,
      'text-anchor': 'middle',
      'font-size': '10',
      'font-weight': points[i].id === 'base' ? '700' : '400',
      fill: points[i].id === 'base' ? 'var(--text)' : 'var(--text-muted)',
    });
    label.textContent = points[i].shortLabel;
    svg.appendChild(label);
  }

  // Axis titles
  const billAxisLabel = svgEl('text', {
    x: 14,
    y: padT + plotH / 2,
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'var(--accent)',
    transform: 'rotate(-90 14 ' + (padT + plotH / 2) + ')',
  });
  billAxisLabel.textContent = 'Daily Bill ($)';
  svg.appendChild(billAxisLabel);

  const carbonAxisLabel = svgEl('text', {
    x: W - 10,
    y: padT + plotH / 2,
    'text-anchor': 'middle',
    'font-size': '10',
    fill: 'var(--carbon-text)',
    transform: 'rotate(90 ' + (W - 10) + ' ' + (padT + plotH / 2) + ')',
  });
  carbonAxisLabel.textContent = 'Daily CO2 (kg)';
  svg.appendChild(carbonAxisLabel);

  // Legend
  const legendY = 20;
  const legendItems = [
    { color: 'var(--accent)', label: 'Daily Bill ($)', x: padL },
    { color: 'var(--carbon)', label: 'Daily CO2 (kg)', x: padL + 160 },
  ];
  for (const item of legendItems) {
    svg.appendChild(svgEl('rect', { x: item.x, y: legendY - 8, width: 12, height: 3, fill: item.color, rx: 1 }));
    const t = svgEl('text', { x: item.x + 16, y: legendY - 3, 'font-size': '10', fill: 'var(--text-muted)' });
    t.textContent = item.label;
    svg.appendChild(t);
  }

  // -------------------------------------------------------------------------
  // Summary table with exact numbers
  // -------------------------------------------------------------------------
  const rows = buildSensitivitySummaryRows(result);
  const table = el('table', { className: 'sensitivity-table' });
  const thead = el('thead');
  const headRow = el('tr');
  const headers = ['Error Level', 'Daily Bill', 'Daily CO2', 'Peak kW', 'Violations', 'Bill Saved', 'CO2 Avoided', 'Bill vs Base', 'CO2 vs Base'];
  for (const h of headers) {
    headRow.appendChild(el('th', { textContent: h }));
  }
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el('tbody');
  for (const row of rows) {
    const tr = el('tr', {
      className: row.isBase ? 'sensitivity-row-base' : '',
      'data-level': row.id,
    });
    tr.appendChild(el('td', { textContent: row.label }));
    tr.appendChild(el('td', { textContent: row.billLabel }));
    tr.appendChild(el('td', { textContent: row.carbonLabel }));
    tr.appendChild(el('td', { textContent: row.peakLabel }));
    tr.appendChild(el('td', { textContent: row.violationLabel }));
    tr.appendChild(el('td', { textContent: row.billSavingsLabel }));
    tr.appendChild(el('td', { textContent: row.carbonSavingsLabel }));
    tr.appendChild(el('td', { className: row.billDeltaClass, textContent: row.billDeltaLabel }));
    tr.appendChild(el('td', { className: row.carbonDeltaClass, textContent: row.carbonDeltaLabel }));
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  tableContainer.appendChild(table);
}

// ---------------------------------------------------------------------------
// ML Metrics Panel
// ---------------------------------------------------------------------------
function renderMLMetrics() {
  const container = $('ml-metrics');
  container.innerHTML = '';
  if (!state.mlModels) return;

  const m = state.mlModels;

  function metricRow(name, value, opts = {}) {
    const { good = null, suffix = '', decimals = 4 } = opts;
    const cls = good === true ? 'good' : good === false ? 'bad' : '';
    const display = typeof value === 'string' ? value : value.toFixed(decimals) + suffix;
    return el('div', { className: 'ml-metric-row' }, [
      el('span', { className: 'metric-name', textContent: name }),
      el('span', { className: `metric-value ${cls}`, textContent: display }),
    ]);
  }

  // Solar group
  const solarGroup = el('div', { className: 'ml-metric-group' }, [
    el('h3', { textContent: 'Solar Forecast (kW)' }),
    metricRow('Recursive R^2', m.solar.metrics.r2, { good: m.solar.metrics.r2 > 0.75, decimals: 4 }),
    metricRow('Recursive MAE', m.solar.metrics.mae, { suffix: ' kW', decimals: 4 }),
    metricRow('Recursive RMSE', m.solar.metrics.rmse, { suffix: ' kW', decimals: 4 }),
    metricRow('Persistence R^2', m.solar.persistenceMetrics.r2, { decimals: 4 }),
    metricRow('Persistence MAE', m.solar.persistenceMetrics.mae, { suffix: ' kW', decimals: 4 }),
    metricRow('Persistence RMSE', m.solar.persistenceMetrics.rmse, { suffix: ' kW', decimals: 4 }),
    metricRow('Beats persistence?', m.solar.metrics.r2 > m.solar.persistenceMetrics.r2 ? 'Yes' : 'No', {
      good: m.solar.metrics.r2 > m.solar.persistenceMetrics.r2,
    }),
  ]);

  // Carbon group (intensity displayed in standard g CO2/kWh; model trains in kg)
  const carbonGroup = el('div', { className: 'ml-metric-group' }, [
    el('h3', { textContent: 'Carbon Intensity (g CO2/kWh)' }),
    metricRow('Recursive R^2', m.carbon.metrics.r2, { good: m.carbon.metrics.r2 > 0.75, decimals: 4 }),
    metricRow('Recursive MAE', m.carbon.metrics.mae * 1000, { suffix: ' gCO2/kWh', decimals: 1 }),
    metricRow('Recursive RMSE', m.carbon.metrics.rmse * 1000, { suffix: ' gCO2/kWh', decimals: 1 }),
    metricRow('Persistence R^2', m.carbon.persistenceMetrics.r2, { decimals: 4 }),
    metricRow('Persistence MAE', m.carbon.persistenceMetrics.mae * 1000, { suffix: ' gCO2/kWh', decimals: 1 }),
    metricRow('Persistence RMSE', m.carbon.persistenceMetrics.rmse * 1000, { suffix: ' gCO2/kWh', decimals: 1 }),
    metricRow('Beats persistence?', m.carbon.metrics.r2 > m.carbon.persistenceMetrics.r2 ? 'Yes' : 'No', {
      good: m.carbon.metrics.r2 > m.carbon.persistenceMetrics.r2,
    }),
  ]);

  // Info group
  const infoGroup = el('div', { className: 'ml-metric-group' }, [
    el('h3', { textContent: 'Training Details' }),
    el('div', { className: 'ml-metric-row' }, [
      el('span', { className: 'metric-name', textContent: 'Model type' }),
      el('span', { className: 'metric-value', textContent: 'Ridge Regression' }),
    ]),
    el('div', { className: 'ml-metric-row' }, [
      el('span', { className: 'metric-name', textContent: 'Solver' }),
      el('span', { className: 'metric-value', textContent: 'Gaussian elim. + partial pivot' }),
    ]),
    metricRow('Train days', m.trainDays, { decimals: 0 }),
    metricRow('Held-out test days', m.testDays, { decimals: 0 }),
    el('div', { className: 'ml-metric-row' }, [
      el('span', { className: 'metric-name', textContent: 'Eval mode' }),
      el('span', { className: 'metric-value', textContent: 'Recursive 24h' }),
    ]),
    metricRow('Ridge alpha', m.alpha, { decimals: 2 }),
    metricRow('Seed', m.seed, { decimals: 0 }),
  ]);

  container.appendChild(solarGroup);
  container.appendChild(carbonGroup);
  container.appendChild(infoGroup);
}

function renderForecastValue() {
  const container = $('forecast-value');
  if (state.scheduleSource !== 'ml' || !state.mlEvalResult) {
    container.hidden = true;
    return;
  }

  const { oracle, mlRealized } = state.mlEvalResult;

  // Both oracle and mlRealized are evaluated on the SAME actuals dataset.
  // oracle: perfect-foresight plan evaluated on actuals.
  // mlRealized: ML-forecast-planned placements evaluated on actuals.
  const oracleBill = oracle.telemetry.billUSD;
  const mlBill = mlRealized.telemetry.billUSD;
  const oracleCarbon = oracle.telemetry.carbonKG;
  const mlCarbon = mlRealized.telemetry.carbonKG;

  const dollarGap = mlBill - oracleBill;
  const carbonGap = mlCarbon - oracleCarbon;

  // Build sign-aware, honest copy.
  let dollarText;
  if (Math.abs(dollarGap) < 0.01) {
    dollarText = `Matches perfect foresight within $0.01/day ($${mlBill.toFixed(2)} vs $${oracleBill.toFixed(2)})`;
  } else if (dollarGap > 0) {
    dollarText = `Forecast uncertainty costs $${dollarGap.toFixed(2)}/day more than perfect foresight ($${mlBill.toFixed(2)} vs $${oracleBill.toFixed(2)})`;
  } else {
    // Negative gap: ML-planned schedule realized slightly cheaper than oracle.
    // This can happen when the greedy optimizer's tie-breaking on the forecast
    // dataset lands on a placement that happens to also be near-optimal on
    // actuals, while the oracle's own greedy path finds a marginally worse
    // local optimum. The gap is small and within greedy tie-break noise.
    dollarText = `ML-planned schedule realized $${Math.abs(dollarGap).toFixed(2)}/day less than the oracle plan ($${mlBill.toFixed(2)} vs $${oracleBill.toFixed(2)}), within greedy tie-break noise on near-equal-cost placements`;
  }

  let carbonText;
  if (Math.abs(carbonGap) < 0.01) {
    carbonText = `carbon within 0.01 kg/day of perfect foresight`;
  } else if (carbonGap > 0) {
    carbonText = `${carbonGap.toFixed(2)} kg CO2/day more than perfect foresight`;
  } else {
    carbonText = `${Math.abs(carbonGap).toFixed(2)} kg CO2/day less than the oracle plan (greedy tie-break noise)`;
  }

  container.hidden = false;
  container.textContent =
    `Value of Perfect Foresight: ${dollarText}; ${carbonText}. ` +
    `Both schedules are evaluated on the same realized actuals. ` +
    `Oracle bill $${oracleBill.toFixed(2)}/${oracleCarbon.toFixed(2)} kg vs ML-planned realized $${mlBill.toFixed(2)}/${mlCarbon.toFixed(2)} kg.`;
}

// ---------------------------------------------------------------------------
// Hash display
// ---------------------------------------------------------------------------
function renderHash() {
  $('hash-value').textContent = state.hash;
  $('footer-hash').textContent = state.hash;
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------
function wireEvents() {
  // The shock chart uses a narrower drawing on phones
  shockNarrow.addEventListener('change', renderShockComparator);

  // Theme toggle
  $('theme-toggle').addEventListener('click', () => {
    state.theme = state.theme === 'dark' ? 'light' : 'dark';
    applyTheme();
    recomputeAll(); // re-render charts with new theme colors
  });

  // Baseline button
  $('baseline-btn').addEventListener('click', () => {
    state.placements = buildBaselinePlacements(state.dataset);
    recomputeAll();
  });

  // Optimize button: apply the already-computed optimized placements.
  // In oracle mode these come from optimize(actuals); in ML mode they come
  // from the ML-forecast plan (evaluated on actuals via evaluateForecastVsOracle).
  $('optimize-btn').addEventListener('click', () => {
    const result = state.optimizedResult;
    state.placements = {
      ev: result.rows.map((r) => r.evKW),
      dishwasher: result.rows.map((r) => r.dishwasherKW),
      laundry: result.rows.map((r) => r.laundryKW),
      pool_pump: result.rows.map((r) => r.poolPumpKW),
      water_heater: result.rows.map((r) => r.waterHeaterKW),
    };
    recomputeAll();
  });

  // Tariff sliders
  $('peak-price-slider').addEventListener('input', (e) => {
    state.peakPrice = parseFloat(e.target.value);
    $('peak-price-value').textContent = state.peakPrice.toFixed(2);
    applyTariffOverride();
  });
  $('offpeak-price-slider').addEventListener('input', (e) => {
    state.offpeakPrice = parseFloat(e.target.value);
    $('offpeak-price-value').textContent = state.offpeakPrice.toFixed(2);
    applyTariffOverride();
  });

  // Lambda slider
  $('lambda-slider').addEventListener('input', (e) => {
    state.lambda = parseFloat(e.target.value);
    $('lambda-value').textContent = state.lambda.toFixed(2);
    state.placements = null; // reset placements on objective change
    recomputeAll();
  });

  // Schedule source radio
  document.querySelectorAll('input[name="schedule-source"]').forEach((radio) => {
    radio.addEventListener('change', (e) => {
      state.scheduleSource = e.target.value;
      state.placements = null;
      recomputeAll();
    });
  });

  // Export buttons
  $('export-schedule-csv').addEventListener('click', () => {
    downloadFile('wattwindow_schedule.csv', scheduleToCSV(state.optimizedResult.rows), 'text/csv');
  });
  $('export-summary-csv').addEventListener('click', () => {
    downloadFile(
      'wattwindow_summary.csv',
      summaryToCSV(state.baselineResult.telemetry, state.optimizedResult.telemetry),
      'text/csv'
    );
  });
  $('export-sensitivity-csv').addEventListener('click', () => {
    if (!state.sensitivityResult) return;
    downloadFile('wattwindow_sensitivity.csv', sensitivityToCSV(state.sensitivityResult), 'text/csv');
  });
  $('export-json').addEventListener('click', () => {
    const report = buildJSONReport(
      state.dataset,
      state.baselineResult,
      state.optimizedResult,
      state.mlModels,
      state.hash
    );
    // Attach storage attribution breakdown (computed live by the engine).
    if (state.attributionResult) {
      report.storageAttribution = state.attributionResult;
    }
    // Attach Pareto frontier sweep (computed live by the engine).
    if (state.paretoResult) {
      report.paretoFrontier = state.paretoResult;
    }
    // Attach forecast uncertainty sensitivity sweep (computed live by the engine).
    if (state.sensitivityResult) {
      report.forecastSensitivity = state.sensitivityResult;
    }
    downloadFile('wattwindow_report.json', JSON.stringify(report, null, 2), 'application/json');
  });

  // Demo buttons
  $('demo-btn').addEventListener('click', startDemo);
  $('reset-demo-btn').addEventListener('click', resetDemo);
  $('demo-next').addEventListener('click', () => advanceDemo(1));
  $('demo-prev').addEventListener('click', () => advanceDemo(-1));
  $('demo-close').addEventListener('click', endDemo);

  // Custom event: share.js dispatches this to apply decoded placements
  // from a shared plan link. Validates the placements shape before applying.
  window.addEventListener('wattwindow:apply-placements', (e) => {
    const placements = e.detail && e.detail.placements;
    if (!placements || typeof placements !== 'object') return;
    const next = {};
    for (const app of state.dataset.appliances) {
      const arr = placements[app.id];
      if (!Array.isArray(arr) || arr.length !== 24) return;
      for (const v of arr) {
        if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return;
      }
      next[app.id] = [...arr];
    }
    state.placements = next;
    recomputeAll();
  });
}

function applyTariffOverride() {
  const preset = PRESETS[state.presetId];
  const tariff = [...preset.tariff];
  for (let h = 0; h < 24; h++) {
    if (h >= 16 && h < 21) tariff[h] = state.peakPrice;
    else if (h < 6) tariff[h] = state.offpeakPrice;
    // Mid hours keep preset values scaled between off-peak and peak
    else tariff[h] = state.offpeakPrice + (state.peakPrice - state.offpeakPrice) * 0.3;
  }
  state.customTariff = tariff;
  state.placements = null;
  if (document.body) document.body.setAttribute('data-tariff-mode', 'custom');
  recomputeAll();
}

function downloadFile(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ---------------------------------------------------------------------------
// Product tour (6 steps)
// ---------------------------------------------------------------------------
const DEMO_STEPS = [
  {
    title: 'The Problem',
    body: 'See that red zone from 16:00 to 21:00? Peak electricity costs about 4x off-peak. Most homes run their EV, dishwasher, and laundry right in that expensive window. Watch the price bars and the carbon line spike together.',
    target: 'section-chart',
    action: null,
  },
  {
    title: 'The Baseline',
    body: 'This is the default schedule: EV plugs in at 18:00, dishwasher at 19:00, laundry at 17:00, water heater at 17:00. All inside peak. Look at the daily bill and carbon in the telemetry cards below. This is what an unoptimized home pays.',
    target: 'section-grid',
    action: () => {
      state.placements = buildBaselinePlacements(state.dataset);
      recomputeAll();
    },
  },
  {
    title: 'Drag to Explore',
    body: 'Try it yourself: drag the dishwasher block from 19:00 into the solar window around midday. The charts and telemetry update live. Red blocks mean a constraint violation. Green means you found a valid slot.',
    target: 'section-grid',
    action: null,
  },
  {
    title: 'On-Device ML Forecast',
    body: 'Scroll to the ML panel. A Ridge Regression model trained entirely in your browser on 60 days of seeded synthetic data forecasts solar and carbon. Toggle Schedule Source to ML Forecast and watch the dashed forecast line overlay the actuals. The R^2 scores are honest held-out test results.',
    target: 'section-ml',
    action: null,
  },
  {
    title: 'Optimize',
    body: 'Press Optimize My Day. The deterministic scheduler re-plans all 24 hours in milliseconds: blocks move to cheap hours, the EV charges overnight, the battery shaves the peak. Same input always produces the same schedule, verified by the hash below.',
    target: 'section-grid',
    action: () => {
      const result = state.optimizedResult;
      state.placements = {
        ev: result.rows.map((r) => r.evKW),
        dishwasher: result.rows.map((r) => r.dishwasherKW),
        laundry: result.rows.map((r) => r.laundryKW),
        pool_pump: result.rows.map((r) => r.poolPumpKW),
        water_heater: result.rows.map((r) => r.waterHeaterKW),
      };
      recomputeAll();
    },
  },
  {
    title: 'Impact & Export',
    body: 'Compare the before and after cards: bill down, carbon down, peak import down, solar self-consumption up. The FNV-1a hash in the footer proves reproducibility. Export the CSV files and open them in any spreadsheet. That is WattWindow: your energy, optimized, offline, deterministic.',
    target: 'section-telemetry',
    action: null,
  },
];

function startDemo() {
  state.demoStep = 0;
  $('demo-overlay').hidden = false;
  $('reset-demo-btn').hidden = false;
  $('demo-btn').hidden = true;
  renderDemoStep();
}

function renderDemoStep() {
  const step = DEMO_STEPS[state.demoStep];
  if (!step) return;

  $('demo-step-counter').textContent = `Step ${state.demoStep + 1} of ${DEMO_STEPS.length}`;
  $('demo-progress-fill').style.width = `${((state.demoStep + 1) / DEMO_STEPS.length) * 100}%`;
  $('demo-step-title').textContent = step.title;
  $('demo-step-body').textContent = step.body;
  $('demo-prev').disabled = state.demoStep === 0;
  $('demo-next').textContent = state.demoStep === DEMO_STEPS.length - 1 ? 'Finish' : 'Next';

  // Run step action
  if (step.action) step.action();

  // Scroll target into view
  const target = $(step.target);
  if (target) {
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.style.outline = '3px solid var(--accent)';
    target.style.outlineOffset = '4px';
    // Clear previous outlines
    document.querySelectorAll('.panel').forEach((p) => {
      if (p.id !== step.target) {
        p.style.outline = '';
        p.style.outlineOffset = '';
      }
    });
  }
}

function advanceDemo(dir) {
  const newStep = state.demoStep + dir;
  if (newStep < 0) return;
  if (newStep >= DEMO_STEPS.length) {
    endDemo();
    return;
  }
  state.demoStep = newStep;
  renderDemoStep();
}

function endDemo() {
  state.demoStep = -1;
  $('demo-overlay').hidden = true;
  $('demo-btn').hidden = false;
  document.querySelectorAll('.panel').forEach((p) => {
    p.style.outline = '';
    p.style.outlineOffset = '';
  });
}

function resetDemo() {
  endDemo();
  state.placements = null;
  state.lambda = 0;
  state.scheduleSource = 'oracle';
  state.customTariff = null;
  $('lambda-slider').value = '0';
  $('lambda-value').textContent = '0.00';
  document.querySelector('input[name="schedule-source"][value="oracle"]').checked = true;
  selectPreset(DEFAULT_PRESET);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
