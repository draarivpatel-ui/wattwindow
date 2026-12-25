// WattWindow main application module.
// Wires the deterministic engine to the DOM. Zero external dependencies.

import {
  PRESETS,
  PRESET_ORDER,
  DEFAULT_PRESET,
  APPLIANCES,
  HOURS,
  buildDataset,
  hourIndex,
} from './engine/presets.js';
import { validateSchedule, placementViolationReason } from './engine/constraints.js';
import {
  optimize,
  evaluateBaseline,
  solveFlows,
  computeTelemetry,
  buildBaselinePlacements,
  objectiveValue,
} from './engine/optimizer.js';
import { trainForecaster, forecastNext24h, buildFeatures } from './engine/ml-forecast.js';
import {
  scheduleToCSV,
  summaryToCSV,
  buildJSONReport,
  scheduleHash,
  fnv1a32,
} from './engine/export.js';

// ---------------------------------------------------------------------------
// Application state
// ---------------------------------------------------------------------------
const state = {
  presetId: DEFAULT_PRESET,
  dataset: null,
  scheduleSource: 'oracle', // 'oracle' | 'ml'
  lambda: 0,
  peakPrice: 0.32,
  offpeakPrice: 0.08,
  placements: null, // current user-edited placements
  baselineResult: null,
  optimizedResult: null,
  currentRows: null,
  mlModels: null,
  mlForecast: null, // { solarForecast, carbonForecast }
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
  state.customTariff = null;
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
function currentDataset() {
  const overrides = {
    lambda: state.lambda,
    tariff: state.customTariff,
  };

  if (state.scheduleSource === 'ml' && state.mlForecast) {
    overrides.solar = state.mlForecast.solarForecast;
    overrides.carbon = state.mlForecast.carbonForecast;
  }

  return buildDataset(state.presetId, overrides);
}

function recomputeAll() {
  state.dataset = currentDataset();

  // Compute ML forecast if needed
  if (state.scheduleSource === 'ml' && state.mlModels) {
    computeMLForecast();
    state.dataset = currentDataset(); // rebuild with forecast
  }

  // Baseline
  state.baselineResult = evaluateBaseline(state.dataset);

  // Current placements: start from baseline if none set
  if (!state.placements) {
    state.placements = buildBaselinePlacements(state.dataset);
  }

  // Solve flows for current placements
  state.currentRows = solveFlows(state.placements, state.dataset);

  // Optimized
  state.optimizedResult = optimize(state.dataset);

  // Hash
  state.hash = scheduleHash(state.optimizedResult.rows);

  // Render everything
  renderTariffChart();
  renderScheduleGrid();
  renderBatteryChart();
  renderTelemetry();
  renderMLMetrics();
  renderHash();
  renderForecastValue();
}

function computeMLForecast() {
  const preset = PRESETS[state.presetId];
  const seed = preset.seed;
  // Build a context provider from the preset's actual weather patterns
  // We derive cloud cover from the ratio of actual solar to clear-sky
  const contextProvider = (h) => {
    const actualSolar = preset.solar[h];
    const elevation = Math.max(0, Math.sin((Math.PI * (h - 6)) / 12));
    const clearSky = 5.0 * elevation;
    const cloudCover = clearSky > 0.01 ? Math.max(0, Math.min(1, 1 - actualSolar / clearSky)) : 0.5;
    return {
      cloudCover,
      temperature: 15,
      isWeekend: false,
      laggedIrradiance: h > 0 ? preset.solar[h - 1] : 0,
    };
  };

  state.mlForecast = forecastNext24h(
    state.mlModels.solar.model,
    state.mlModels.carbon.model,
    contextProvider
  );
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
  const padT = 24;
  const padB = 40;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const barW = plotW / 24;

  const ds = state.dataset;
  const maxPrice = Math.max(...ds.tariff) * 1.15;
  const maxSolar = Math.max(...ds.solar, 1) * 1.15;
  const maxCarbon = Math.max(...ds.carbon) * 1.15;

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

  // Legend
  const legendY = padT + 4;
  const legendItems = [
    { color: 'var(--accent)', label: 'Price', x: padL + 200 },
    { color: 'var(--solar)', label: 'Solar actual', x: padL + 280 },
    { color: 'var(--carbon)', label: 'Carbon kg/kWh', x: padL + 400 },
  ];
  if (state.scheduleSource === 'ml') {
    legendItems.push({ color: 'var(--solar-forecast)', label: 'ML forecast', x: padL + 540 });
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
    `Solar ${ds.solar[h].toFixed(2)} kW | Carbon ${ds.carbon[h].toFixed(3)} kg/kWh | ` +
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
    // EV: move this hour's charge to the target hour
    const power = state.placements[appId][fromHour];
    state.placements[appId][fromHour] = 0;
    state.placements[appId][toHour] = (state.placements[appId][toHour] || 0) + power;
  }

  recomputeAll();
}

function renderViolationBanner() {
  const banner = $('violation-banner');
  const violations = validateSchedule(state.currentRows, state.dataset);
  if (violations.length > 0) {
    banner.hidden = false;
    banner.textContent = 'Constraint violations: ' + violations.slice(0, 3).join('; ') + (violations.length > 3 ? ` (and ${violations.length - 3} more)` : '');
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
  const padR = 56;
  const padT = 24;
  const padB = 40;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const barW = plotW / 24;

  const rows = state.currentRows;
  const maxPower = Math.max(
    ...rows.map((r) => Math.max(r.gridImportKW, r.gridExportKW, r.batteryChargeKW, r.batteryDischargeKW)),
    1
  );

  // Zero line
  const zeroY = padT + plotH / 2;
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

  // Legend
  const legendItems = [
    { color: 'var(--battery)', label: 'Battery SoC %', x: padL },
    { color: 'var(--import)', label: 'Grid import kW', x: padL + 160 },
    { color: 'var(--export)', label: 'Grid export kW', x: padL + 300 },
  ];
  for (const item of legendItems) {
    svg.appendChild(svgEl('rect', { x: item.x, y: padT - 14, width: 12, height: 3, fill: item.color, rx: 1 }));
    const t = svgEl('text', { x: item.x + 16, y: padT - 9, 'font-size': '10', fill: 'var(--text-muted)' });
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
  const opt = state.optimizedResult.telemetry;

  const cards = [
    {
      title: 'Daily Bill',
      baseline: `$${base.billUSD.toFixed(2)}`,
      optimized: `$${opt.billUSD.toFixed(2)}`,
      delta: opt.billUSD - base.billUSD,
      deltaPct: base.billUSD !== 0 ? ((opt.billUSD - base.billUSD) / base.billUSD) * 100 : 0,
      unit: '$',
      lowerIsBetter: true,
      annual: `$${opt.annualizedBillUSD.toFixed(0)}/yr optimized vs $${base.annualizedBillUSD.toFixed(0)}/yr baseline`,
    },
    {
      title: 'Net Carbon',
      baseline: `${base.carbonKG.toFixed(2)} kg`,
      optimized: `${opt.carbonKG.toFixed(2)} kg`,
      delta: opt.carbonKG - base.carbonKG,
      deltaPct: base.carbonKG !== 0 ? ((opt.carbonKG - base.carbonKG) / base.carbonKG) * 100 : 0,
      unit: 'kg',
      lowerIsBetter: true,
      annual: `${opt.annualizedCarbonKG.toFixed(0)} kg/yr optimized vs ${base.annualizedCarbonKG.toFixed(0)} kg/yr baseline`,
    },
    {
      title: 'Peak-Hour Import (16-21)',
      baseline: `${base.peakImportKW.toFixed(2)} kW`,
      optimized: `${opt.peakImportKW.toFixed(2)} kW`,
      delta: opt.peakImportKW - base.peakImportKW,
      deltaPct: base.peakImportKW !== 0 ? ((opt.peakImportKW - base.peakImportKW) / base.peakImportKW) * 100 : 0,
      unit: 'kW',
      lowerIsBetter: true,
      annual: 'Max grid draw during the 4 PM to 9 PM peak window',
    },
    {
      title: 'Solar Self-Consumption',
      baseline: `${base.solarSelfConsumptionPct.toFixed(1)}%`,
      optimized: `${opt.solarSelfConsumptionPct.toFixed(1)}%`,
      delta: opt.solarSelfConsumptionPct - base.solarSelfConsumptionPct,
      deltaPct: base.solarSelfConsumptionPct !== 0 ? ((opt.solarSelfConsumptionPct - base.solarSelfConsumptionPct) / base.solarSelfConsumptionPct) * 100 : 0,
      unit: '%',
      lowerIsBetter: false,
      annual: 'Share of rooftop solar used on-site instead of exported',
    },
  ];

  for (const card of cards) {
    const isGood = card.lowerIsBetter ? card.delta < -1e-9 : card.delta > 1e-9;
    const isBad = card.lowerIsBetter ? card.delta > 1e-9 : card.delta < -1e-9;
    const deltaClass = isGood ? 'good' : isBad ? 'bad' : 'neutral';
    const deltaSign = card.delta > 0 ? '+' : '';
    const pctSign = card.deltaPct > 0 ? '+' : '';

    const cardEl = el('div', { className: 'telemetry-card' }, [
      el('h3', { textContent: card.title }),
      el('div', { className: 'telemetry-values' }, [
        el('span', { className: 'telemetry-baseline', textContent: card.baseline }),
        el('span', { className: 'telemetry-arrow', textContent: '->' }),
        el('span', { className: 'telemetry-optimized', textContent: card.optimized }),
      ]),
      el('span', {
        className: `telemetry-delta ${deltaClass}`,
        textContent: `${deltaSign}${card.delta.toFixed(2)} ${card.unit} (${pctSign}${card.deltaPct.toFixed(1)}%)`,
      }),
      el('p', { className: 'telemetry-annual', textContent: card.annual }),
    ]);
    container.appendChild(cardEl);
  }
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
    return el('div', { className: 'ml-metric-row' }, [
      el('span', { className: 'metric-name', textContent: name }),
      el('span', { className: `metric-value ${cls}`, textContent: value.toFixed(decimals) + suffix }),
    ]);
  }

  // Solar group
  const solarGroup = el('div', { className: 'ml-metric-group' }, [
    el('h3', { textContent: 'Solar Forecast (kW)' }),
    metricRow('Held-out R^2', m.solar.metrics.r2, { good: m.solar.metrics.r2 > 0.85, decimals: 4 }),
    metricRow('Held-out MAE', m.solar.metrics.mae, { suffix: ' kW', decimals: 4 }),
    metricRow('Held-out RMSE', m.solar.metrics.rmse, { suffix: ' kW', decimals: 4 }),
    metricRow('Persistence R^2', m.solar.persistenceMetrics.r2, { decimals: 4 }),
    metricRow('Persistence MAE', m.solar.persistenceMetrics.mae, { suffix: ' kW', decimals: 4 }),
    metricRow('Beats persistence?', m.solar.metrics.r2 > m.solar.persistenceMetrics.r2 ? 1 : 0, {
      good: m.solar.metrics.r2 > m.solar.persistenceMetrics.r2,
      decimals: 0,
    }),
  ]);

  // Carbon group
  const carbonGroup = el('div', { className: 'ml-metric-group' }, [
    el('h3', { textContent: 'Carbon Intensity (kg CO2/kWh)' }),
    metricRow('Held-out R^2', m.carbon.metrics.r2, { good: m.carbon.metrics.r2 > 0.85, decimals: 4 }),
    metricRow('Held-out MAE', m.carbon.metrics.mae, { suffix: ' kg', decimals: 4 }),
    metricRow('Held-out RMSE', m.carbon.metrics.rmse, { suffix: ' kg', decimals: 4 }),
    metricRow('Persistence R^2', m.carbon.persistenceMetrics.r2, { decimals: 4 }),
    metricRow('Persistence MAE', m.carbon.persistenceMetrics.mae, { suffix: ' kg', decimals: 4 }),
    metricRow('Beats persistence?', m.carbon.metrics.r2 > m.carbon.persistenceMetrics.r2 ? 1 : 0, {
      good: m.carbon.metrics.r2 > m.carbon.persistenceMetrics.r2,
      decimals: 0,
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
    metricRow('Ridge alpha', m.alpha, { decimals: 2 }),
    metricRow('Seed', m.seed, { decimals: 0 }),
  ]);

  container.appendChild(solarGroup);
  container.appendChild(carbonGroup);
  container.appendChild(infoGroup);
}

function renderForecastValue() {
  const container = $('forecast-value');
  if (state.scheduleSource !== 'ml') {
    container.hidden = true;
    return;
  }

  // Compute the gap between oracle and ML schedule costs
  const oracleDataset = buildDataset(state.presetId, { lambda: state.lambda });
  const oracleResult = optimize(oracleDataset);

  const mlDataset = currentDataset();
  const mlResult = optimize(mlDataset);

  const dollarGap = mlResult.telemetry.billUSD - oracleResult.telemetry.billUSD;
  const carbonGap = mlResult.telemetry.carbonKG - oracleResult.telemetry.carbonKG;

  container.hidden = false;
  container.textContent =
    `Forecast Value: scheduling on the ML forecast instead of perfect foresight costs ` +
    `$${Math.abs(dollarGap).toFixed(3)}/day more (${dollarGap >= 0 ? 'worse' : 'better'}) and ` +
    `${Math.abs(carbonGap).toFixed(3)} kg CO2/day ${carbonGap >= 0 ? 'more' : 'less'}. ` +
    `This is the honest price of not having a crystal ball.`;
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

  // Optimize button
  $('optimize-btn').addEventListener('click', () => {
    const result = optimize(state.dataset);
    // Extract placements from optimized rows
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
  $('export-json').addEventListener('click', () => {
    const report = buildJSONReport(
      state.dataset,
      state.baselineResult,
      state.optimizedResult,
      state.mlModels,
      state.hash
    );
    downloadFile('wattwindow_report.json', JSON.stringify(report, null, 2), 'application/json');
  });

  // Demo buttons
  $('demo-btn').addEventListener('click', startDemo);
  $('reset-demo-btn').addEventListener('click', resetDemo);
  $('demo-next').addEventListener('click', () => advanceDemo(1));
  $('demo-prev').addEventListener('click', () => advanceDemo(-1));
  $('demo-close').addEventListener('click', endDemo);
}

function applyTariffOverride() {
  const preset = PRESETS[state.presetId];
  const tariff = [...preset.tariff];
  for (let h = 0; h < 24; h++) {
    if (h >= 16 && h < 21) tariff[h] = state.peakPrice;
    else if (h < 6) tariff[h] = state.offpeakPrice;
    // Mid hours keep preset values scaled between off-peak and peak
    else if (h < 16) tariff[h] = state.offpeakPrice + (state.peakPrice - state.offpeakPrice) * 0.3;
    else tariff[h] = state.offpeakPrice + (state.peakPrice - state.offpeakPrice) * 0.3;
  }
  state.customTariff = tariff;
  state.placements = null;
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
// Guided Demo (6 steps)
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
      const result = optimize(state.dataset);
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
