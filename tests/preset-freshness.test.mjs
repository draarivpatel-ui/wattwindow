// WattWindow test suite: preset-switch state freshness (P1-1 regression).
// The v9 selectPreset() did not reset state.placements, so drag/edit
// overrides from one preset carried onto the next (for example a 40 kWh EV
// charge carried onto the 56 kWh EV Road-Trip target, producing phantom
// constraint violations the user never caused). This suite extracts the real
// selectPreset() function from src/app.js, runs it in a node:vm sandbox with
// a mock DOM, and proves:
//   1. switching presets clears user placements,
//   2. the post-switch schedule has 0 phantom violations on EV Road-Trip,
//   3. the test has teeth: with the old carry-over behavior the same
//      scenario produces real phantom violations.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { PRESETS, buildDataset } from '../src/engine/presets.js';
import { optimize, solveFlows, buildBaselinePlacements } from '../src/engine/optimizer.js';
import { validateSchedule } from '../src/engine/constraints.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP_SRC = readFileSync(join(ROOT, 'src/app.js'), 'utf8');

// ---------------------------------------------------------------------------
// Extract the real selectPreset() function source from app.js
// ---------------------------------------------------------------------------
function extractSelectPreset(src) {
  const start = src.indexOf('function selectPreset(id) {');
  assert.ok(start >= 0, 'selectPreset function found in app.js');
  // The function ends at the first closing brace at column 0 after start.
  const end = src.indexOf('\n}\n', start);
  assert.ok(end > start, 'selectPreset end brace found');
  return src.slice(start, end + 3);
}

const SELECT_PRESET_SRC = extractSelectPreset(APP_SRC);

// ---------------------------------------------------------------------------
// Run selectPreset in a vm sandbox with a mock DOM and mock recomputeAll
// ---------------------------------------------------------------------------
function runSelectPreset(initialState, presetId) {
  const calls = { recomputeAll: 0 };
  const sandbox = {
    state: { ...initialState },
    PRESETS,
    // Mock DOM: sliders absent (guarded by if), value labels inert.
    $: (id) => {
      if (id === 'peak-price-value' || id === 'offpeak-price-value') {
        return { textContent: '' };
      }
      return null;
    },
    document: {
      querySelectorAll: () => [],
    },
    recomputeAll: () => {
      calls.recomputeAll++;
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(SELECT_PRESET_SRC + '\nselectPreset(' + JSON.stringify(presetId) + ');', sandbox);
  return { state: sandbox.state, calls };
}

// Simulate what recomputeAll() does with placements after a preset switch:
// when state.placements is null it defaults to the new preset's optimized
// schedule; when placements carry over they are solved as-is on the new
// dataset. Returns the violation list for the resulting schedule.
function violationsAfterSwitch(presetId, placements) {
  const ds = buildDataset(presetId, { lambda: 0 });
  let effective = placements;
  if (!effective) {
    const result = optimize(ds);
    effective = {
      ev: result.rows.map((r) => r.evKW),
      dishwasher: result.rows.map((r) => r.dishwasherKW),
      laundry: result.rows.map((r) => r.laundryKW),
      pool_pump: result.rows.map((r) => r.poolPumpKW),
      water_heater: result.rows.map((r) => r.waterHeaterKW),
    };
  }
  const rows = solveFlows(effective, ds);
  return validateSchedule(rows, ds);
}

// A user-dragged winter_weekday placement: dishwasher moved from 19:00 to
// 10:00 (outside its [18,24) window, as a user drag can do), EV charge
// pattern from the winter optimized schedule (40 kWh target).
function draggedWinterPlacements() {
  const ds = buildDataset('winter_weekday', { lambda: 0 });
  const result = optimize(ds);
  const placements = {
    ev: result.rows.map((r) => r.evKW),
    dishwasher: result.rows.map((r) => r.dishwasherKW),
    laundry: result.rows.map((r) => r.laundryKW),
    pool_pump: result.rows.map((r) => r.poolPumpKW),
    water_heater: result.rows.map((r) => r.waterHeaterKW),
  };
  // User drag: dishwasher 19:00 -> 10:00.
  placements.dishwasher = new Array(24).fill(0);
  placements.dishwasher[10] = 1.5;
  return placements;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------
describe('selectPreset state freshness (P1-1)', () => {
  test('selectPreset source resets state.placements', () => {
    // Static guard: the fix must be present in the shipped source.
    const body = SELECT_PRESET_SRC;
    const resetIndex = body.indexOf('state.placements = null');
    assert.ok(resetIndex >= 0, 'selectPreset sets state.placements = null');
    assert.ok(
      resetIndex < body.indexOf('recomputeAll()'),
      'placements reset happens before recomputeAll()'
    );
  });

  test('switching winter_weekday -> ev_road_trip clears user placements', () => {
    const dragged = draggedWinterPlacements();
    const { state, calls } = runSelectPreset(
      {
        presetId: 'winter_weekday',
        customTariff: null,
        peakPrice: 0.32,
        offpeakPrice: 0.08,
        placements: dragged,
      },
      'ev_road_trip'
    );
    assert.equal(state.presetId, 'ev_road_trip');
    assert.equal(state.placements, null, 'user placements cleared on preset switch');
    assert.equal(state.customTariff, null, 'custom tariff cleared on preset switch');
    assert.equal(calls.recomputeAll, 1, 'recomputeAll ran exactly once');
  });

  test('post-switch schedule on EV Road-Trip has 0 phantom violations', () => {
    const dragged = draggedWinterPlacements();
    const { state } = runSelectPreset(
      {
        presetId: 'winter_weekday',
        customTariff: null,
        peakPrice: 0.32,
        offpeakPrice: 0.08,
        placements: dragged,
      },
      'ev_road_trip'
    );
    // With placements cleared, recomputeAll defaults to the new preset's
    // optimized schedule: zero violations.
    const violations = violationsAfterSwitch('ev_road_trip', state.placements);
    assert.deepEqual(violations, [], 'no phantom violations after preset switch');
  });

  test('every preset switch clears placements (all 4 presets, both directions)', () => {
    const ids = Object.keys(PRESETS);
    for (const from of ids) {
      for (const to of ids) {
        if (from === to) continue;
        const dragged = draggedWinterPlacements();
        const { state } = runSelectPreset(
          {
            presetId: from,
            customTariff: [0.1, 0.2],
            peakPrice: 0.32,
            offpeakPrice: 0.08,
            placements: dragged,
          },
          to
        );
        assert.equal(state.placements, null, `${from} -> ${to}: placements cleared`);
        assert.equal(state.customTariff, null, `${from} -> ${to}: custom tariff cleared`);
        const violations = violationsAfterSwitch(to, state.placements);
        assert.deepEqual(violations, [], `${from} -> ${to}: no phantom violations`);
      }
    }
  });

  test('regression teeth: the old carry-over behavior produced phantom violations', () => {
    // Prove the test can fail: if placements carried over (the v9 bug), the
    // winter 40 kWh EV charge violates the 56 kWh road-trip target and the
    // dragged dishwasher sits outside its window on the new preset.
    const dragged = draggedWinterPlacements();
    const violations = violationsAfterSwitch('ev_road_trip', dragged);
    assert.ok(violations.length > 0, 'carried-over placements DO produce violations (bug reproduced)');
    assert.ok(
      violations.some((v) => v.includes('EV Charger')),
      'the EV target violation appears with carry-over'
    );
  });

  test('baseline-button placements also never survive a preset switch', () => {
    // Another placements source: the baseline button sets placements
    // explicitly. Switching presets afterwards must still clear them.
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const baselinePlacements = buildBaselinePlacements(ds);
    const { state } = runSelectPreset(
      {
        presetId: 'winter_weekday',
        customTariff: null,
        peakPrice: 0.32,
        offpeakPrice: 0.08,
        placements: baselinePlacements,
      },
      'cloudy_low_solar'
    );
    assert.equal(state.placements, null, 'baseline placements cleared on switch');
    const violations = violationsAfterSwitch('cloudy_low_solar', state.placements);
    assert.deepEqual(violations, [], 'no phantom violations on cloudy_low_solar');
  });
});

// ---------------------------------------------------------------------------
// Main-grid unscheduled appliance disclosure (v10)
// ---------------------------------------------------------------------------
// At high carbon weights the greedy optimizer can leave a block appliance
// completely unscheduled (all-zero placement), which validateSchedule does
// not flag because it only inspects blocks that exist. renderViolationBanner
// must disclose it so the main grid never implies a dropped appliance ran.
describe('unscheduled appliance disclosure (main grid)', () => {
  function extractRenderViolationBanner(src) {
    const start = src.indexOf('function renderViolationBanner() {');
    assert.ok(start >= 0, 'renderViolationBanner found in app.js');
    const end = src.indexOf('\n}\n', start);
    assert.ok(end > start, 'renderViolationBanner end brace found');
    return src.slice(start, end + 3);
  }

  function runBanner(state) {
    const banner = { hidden: true, textContent: '' };
    const sandbox = {
      state,
      $: (id) => (id === 'violation-banner' ? banner : null),
      validateSchedule,
    };
    vm.createContext(sandbox);
    vm.runInContext(extractRenderViolationBanner(APP_SRC) + '\nrenderViolationBanner();', sandbox);
    return banner;
  }

  test('optimized schedule at lambda=0 shows no banner', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0 });
    const result = optimize(ds);
    const placements = {
      ev: result.rows.map((r) => r.evKW),
      dishwasher: result.rows.map((r) => r.dishwasherKW),
      laundry: result.rows.map((r) => r.laundryKW),
      pool_pump: result.rows.map((r) => r.poolPumpKW),
      water_heater: result.rows.map((r) => r.waterHeaterKW),
    };
    const banner = runBanner({ currentRows: result.rows, dataset: ds, placements });
    assert.equal(banner.hidden, true, 'banner hidden for a fully placed schedule');
  });

  test('unscheduled pool pump at high carbon weight is disclosed in the banner', () => {
    // Winter Peak Weekday at lambda=2.5: the water heater takes the midday
    // window and the greedy optimizer leaves the pool pump unscheduled.
    const ds = buildDataset('winter_weekday', { lambda: 2.5 });
    const result = optimize(ds);
    const dropped = ds.appliances.filter(
      (a) => a.type === 'block' && result.placements[a.id].every((v) => v <= 1e-6)
    );
    assert.ok(dropped.length > 0, 'precondition: optimizer drops an appliance at lambda=2.5');
    assert.ok(validateSchedule(result.rows, ds).length === 0, 'precondition: validateSchedule is silent about it');
    const placements = {
      ev: result.rows.map((r) => r.evKW),
      dishwasher: result.rows.map((r) => r.dishwasherKW),
      laundry: result.rows.map((r) => r.laundryKW),
      pool_pump: result.rows.map((r) => r.poolPumpKW),
      water_heater: result.rows.map((r) => r.waterHeaterKW),
    };
    const banner = runBanner({ currentRows: result.rows, dataset: ds, placements });
    assert.equal(banner.hidden, false, 'banner shown for an unscheduled appliance');
    assert.ok(banner.textContent.includes('Pool Pump'), 'banner names the appliance');
    assert.ok(banner.textContent.includes('unscheduled'), 'banner says unscheduled');
  });
});
