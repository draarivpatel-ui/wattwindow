// WattWindow Grid Shock Comparator tests.
// Covers: film-number parity on the normal day, deterministic re-planning,
// monotonicity (price, solar, battery size), blackout energy accounting,
// survival bounds, non-mutation, unscheduled-load disclosure, display text,
// published README numbers, service worker precache, print exclusion.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { PRESET_ORDER, PRESETS, buildDataset } from '../src/engine/presets.js';
import { optimize, compare, buildBaselinePlacements } from '../src/engine/optimizer.js';
import { validateSchedule } from '../src/engine/constraints.js';
import { scheduleHash } from '../src/engine/export.js';
import {
  SHOCK_ORDER,
  OUTAGE_PLANNING_PRICE,
  buildEventDataset,
  buildPlanningDataset,
  computeShockComparison,
  computeShockEvent,
  describeReplan,
  describeSurvival,
  formatClock,
  formatDuration,
  formatMoney,
  formatRunHours,
  formatSigned,
  getShockEvent,
  islandSurvival,
  placementsFromRows,
} from '../src/engine/shocks.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');
const LAMBDAS = [0, 0.7, 2.5];
const near = (a, b, msg, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a} vs ${b}`);
const total = (values) => values.reduce((a, v) => a + v, 0);

const PRESET_HASHES = {
  winter_weekday: '06a3c474',
  summer_heatwave: '3752e126',
  ev_road_trip: '3c5f75be',
  cloudy_low_solar: 'e2656c33',
};

function eachCase(fn) {
  for (const presetId of PRESET_ORDER) {
    for (const lambda of LAMBDAS) {
      fn(buildDataset(presetId, { lambda }), `${presetId}/lambda ${lambda}`);
    }
  }
}

function deepFreeze(o) {
  if (o && typeof o === 'object' && !Object.isFrozen(o)) {
    Object.freeze(o);
    Object.values(o).forEach(deepFreeze);
  }
  return o;
}

describe('shock events: normal day parity', () => {
  test('winter normal card matches the numbers in the demo film', () => {
    const e = computeShockEvent(buildDataset('winter_weekday'), 'normal');
    assert.equal(formatMoney(e.naive.billUSD), '$12.46');
    assert.equal(formatMoney(e.replan.billUSD), '$4.19');
    assert.equal(e.peakShavedKWh.toFixed(2), '29.91');
  });

  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: normal event equals compare() and keeps the pinned hash`, () => {
      const ds = buildDataset(presetId);
      const e = computeShockEvent(ds, 'normal');
      const c = compare(ds);
      assert.equal(e.naive.billUSD, c.baseline.telemetry.billUSD);
      assert.equal(e.replan.billUSD, c.optimized.telemetry.billUSD);
      assert.equal(e.replan.carbonKG, c.optimized.telemetry.carbonKG);
      near(e.peakShavedKWh, c.onPeakKWhShifted, 'on-peak shifted');
      assert.equal(e.hash, PRESET_HASHES[presetId]);
      assert.equal(e.movedKWh, 0);
    });
  }
});

describe('shock events: determinism and non-mutation', () => {
  test('same input gives byte-identical output', () => {
    eachCase((ds, name) => {
      assert.equal(JSON.stringify(computeShockComparison(ds)), JSON.stringify(computeShockComparison(ds)), name);
    });
  });

  test('a deep-frozen dataset and plan survive all events unchanged', () => {
    for (const presetId of PRESET_ORDER) {
      const ds = buildDataset(presetId);
      const placements = placementsFromRows(optimize(ds).rows, ds);
      const before = JSON.stringify([ds, placements]);
      computeShockComparison(deepFreeze(ds), deepFreeze(placements));
      assert.equal(JSON.stringify([ds, placements]), before);
      assert.equal(scheduleHash(optimize(buildDataset(presetId)).rows), PRESET_HASHES[presetId]);
    }
  });

  test('returned plans are copies, so editing one cannot reach the caller', () => {
    const ds = buildDataset('winter_weekday');
    const placements = placementsFromRows(optimize(ds).rows, ds);
    const e = computeShockEvent(ds, 'flex_alert', placements);
    e.currentPlacements.ev[0] = 99;
    e.placements.ev[0] = 99;
    assert.notEqual(placements.ev[0], 99);
  });

  test('reported schedule is the one behind the reported bill (rows, not stale placements)', () => {
    eachCase((ds, name) => {
      for (const id of ['normal', 'flex_alert', 'heavy_cloud']) {
        const e = computeShockEvent(ds, id);
        assert.deepEqual(e.placements, placementsFromRows(e.replan.rows, ds), `${name}/${id}`);
      }
    });
  });
});

describe('shock events: event definitions', () => {
  test('flex alert doubles 16:00-20:00 only and leaves solar and carbon alone', () => {
    const ds = buildDataset('winter_weekday');
    const ev = buildEventDataset(ds, 'flex_alert');
    ds.tariff.forEach((p, h) => assert.equal(ev.tariff[h], h >= 16 && h < 20 ? p * 2 : p));
    assert.deepEqual(ev.solar, ds.solar);
    assert.deepEqual(ev.carbon, ds.carbon);
  });

  test('heavy cloud removes 60 percent of solar every hour', () => {
    const ds = buildDataset('summer_heatwave');
    near(total(buildEventDataset(ds, 'heavy_cloud').solar), total(ds.solar) * 0.4, 'solar total');
  });

  test('outage planning price never reaches a reported price or bill', () => {
    eachCase((ds, name) => {
      const e = computeShockEvent(ds, 'evening_outage');
      assert.equal(buildPlanningDataset(ds, 'evening_outage').tariff[18], OUTAGE_PLANNING_PRICE);
      assert.deepEqual(e.tariff, ds.tariff, name);
      for (const house of [e.naive, e.keep, e.replan]) {
        house.rows.forEach((r) => assert.equal(r.priceUSD, ds.tariff[r.hour]));
        assert.ok(house.billUSD < 30, `${name} bill ${house.billUSD}`);
      }
    });
  });

  test('unknown event throws', () => {
    assert.throws(() => getShockEvent('nope'), /Unknown shock event/);
  });
});

describe('shock events: monotonicity', () => {
  test('doubling the peak price increases the savings protected on every preset', () => {
    eachCase((ds, name) => {
      const normal = computeShockEvent(ds, 'normal');
      const flex = computeShockEvent(ds, 'flex_alert');
      assert.ok(flex.savingsProtectedUSD > normal.savingsProtectedUSD + 1, name);
      assert.ok(flex.naive.billUSD > normal.naive.billUSD, name);
    });
  });

  test('cloud cuts the solar kWh used at home and raises the bill', () => {
    eachCase((ds, name) => {
      const normal = computeShockEvent(ds, 'normal');
      const cloud = computeShockEvent(ds, 'heavy_cloud');
      for (const house of ['naive', 'replan']) {
        assert.ok(cloud[house].solarUsedKWh < normal[house].solarUsedKWh, `${name}/${house} solar`);
        assert.ok(cloud[house].billUSD > normal[house].billUSD, `${name}/${house} bill`);
      }
    });
  });

  test('re-planned beats naive on bill and carbon in every event', () => {
    eachCase((ds, name) => {
      for (const e of computeShockComparison(ds).events) {
        assert.ok(e.savingsProtectedUSD > 0, `${name}/${e.id} bill`);
        assert.ok(e.carbonDeltaKG < 0, `${name}/${e.id} carbon`);
      }
    });
  });

  test('survival never improves with a bigger load or a smaller charge', () => {
    const ds = buildDataset('winter_weekday');
    const event = getShockEvent('evening_outage');
    for (let soc = 0; soc <= 10; soc += 0.5) {
      let last = Infinity;
      for (const kw of [0.2, 0.4, 1, 1.5, 3, 4.5]) {
        const s = islandSurvival(soc, kw, ds, event);
        assert.ok(s.survivalHours <= last + 1e-9, `soc ${soc} load ${kw}`);
        assert.ok(s.survivalHours <= islandSurvival(soc + 0.5, kw, ds, event).survivalHours + 1e-9);
        last = s.survivalHours;
      }
    }
  });
});

describe('blackout accounting', () => {
  test('energy balances every hour and the grid is dead from 17:00 to 21:00', () => {
    eachCase((ds, name) => {
      const e = computeShockEvent(ds, 'evening_outage');
      for (const house of [e.naive, e.keep, e.replan]) {
        for (const r of house.rows) {
          near(
            r.solarKW + r.batteryDischargeKW + r.gridImportKW + r.unservedKWh,
            r.totalLoadKW + r.batteryChargeKW + r.gridExportKW + r.curtailedKWh,
            `${name} hour ${r.hour}`
          );
          assert.ok(r.batterySocPct >= -1e-9 && r.batterySocPct <= 100 + 1e-9);
          assert.ok(r.batteryDischargeKW <= ds.battery.maxDischargeKW + 1e-9);
          if (r.hour >= 17 && r.hour < 21) {
            assert.equal(r.gridImportKW, 0);
            assert.equal(r.gridExportKW, 0);
          }
        }
      }
    });
  });

  test('battery charge follows charge and discharge through the whole day', () => {
    eachCase((ds, name) => {
      const e = computeShockEvent(ds, 'evening_outage');
      for (const house of [e.naive, e.keep, e.replan]) {
        let soc = 5;
        for (const r of house.rows) {
          soc += r.batteryChargeKW * ds.battery.etaC - r.batteryDischargeKW / ds.battery.etaD;
          near((r.batterySocPct / 100) * ds.battery.capacityKWh, soc, `${name} hour ${r.hour}`);
        }
      }
    });
  });

  test('every blocked appliance kWh is bought back, so the naive bill is like for like', () => {
    eachCase((ds, name) => {
      const { naive } = computeShockEvent(ds, 'evening_outage');
      assert.ok(naive.outage.blockedKWh > 25, name);
      near(naive.outage.neverDeliveredKWh, 0, name);
      const planned = total(naive.plannedLoadKW);
      const served = total(naive.rows.map((r) => r.totalLoadKW - r.unservedKWh));
      near(served + naive.outage.criticalUnservedKWh, planned, `${name} energy delivered`);
      naive.rows.forEach((r) => assert.ok(r.evKW <= 7.2 + 1e-9, 'EV stays within its charger rating'));
      for (let h = 7; h < 17; h++) assert.equal(naive.rows[h].evKW, 0, 'EV restarts only in its allowed hours');
    });
  });

  test('battery energy delivered in the blackout is bounded by what was stored', () => {
    eachCase((ds, name) => {
      const e = computeShockEvent(ds, 'evening_outage');
      for (const house of [e.naive, e.keep, e.replan]) {
        const o = house.outage;
        const delivered = total(house.rows.slice(17, 21).map((r) => r.batteryDischargeKW));
        const charged = total(house.rows.slice(17, 21).map((r) => r.batteryChargeKW));
        assert.ok(o.socStartKWh <= ds.battery.capacityKWh + 1e-9);
        assert.ok(delivered <= (o.socStartKWh + charged * ds.battery.etaC) * ds.battery.etaD + 1e-6, name);
      }
    });
  });

  test('re-planned keeps flexible loads out of the blackout and critical load on', () => {
    eachCase((ds, name) => {
      const e = computeShockEvent(ds, 'evening_outage');
      for (const app of ds.appliances) {
        assert.equal(total(e.placements[app.id].slice(17, 21)), 0, `${name} ${app.id}`);
      }
      assert.equal(e.replan.outage.survives, true, name);
      assert.equal(e.replan.outage.blockedKWh, 0, name);
      if (e.unscheduled.length === 0) {
        assert.deepEqual(validateSchedule(optimize(buildPlanningDataset(ds, 'evening_outage')).rows, ds), [], name);
      }
    });
  });

  test('naive battery runs empty before the grid returns on every preset', () => {
    for (const presetId of PRESET_ORDER) {
      const o = computeShockEvent(buildDataset(presetId), 'evening_outage').naive.outage;
      assert.equal(o.survives, false);
      assert.ok(o.emptyAt > 17 && o.emptyAt < 21);
      assert.ok(o.criticalUnservedKWh > 0);
      assert.match(describeSurvival(o), /^Battery empty at \d\d:\d\d\./);
    }
  });
});

describe('island survival by hand', () => {
  const event = getShockEvent('evening_outage');
  const dark = { ...buildDataset('winter_weekday'), solar: new Array(24).fill(0) };
  const eta = Math.sqrt(0.9);

  test('5 kWh at 3 kW lasts 5 * sqrt(0.9) / 3 hours', () => {
    const s = islandSurvival(5, 3, dark, event);
    near(s.survivalHours, (5 * eta) / 3, 'hours');
    near(s.emptyAt, 17 + (5 * eta) / 3, 'empty at');
    assert.equal(s.survives, false);
    near(s.socEndKWh, 0, 'soc end');
  });

  test('0.4 kW for 4 h draws 1.6 / sqrt(0.9) kWh', () => {
    const s = islandSurvival(5, 0.4, dark, event);
    assert.equal(s.survives, true);
    assert.equal(s.emptyAt, null);
    near(s.socEndKWh, 5 - 1.6 / eta, 'soc end');
  });

  test('empty battery without sun fails at once; zero critical hours past the inverter limit', () => {
    assert.equal(islandSurvival(0, 0.4, dark, event).survivalHours, 0);
    assert.equal(islandSurvival(10, 6, dark, event).survivalHours, 0);
  });
});

describe('current plan and disclosure', () => {
  test('flex alert needs no change on any preset at the default weight, and says so', () => {
    for (const presetId of PRESET_ORDER) {
      const e = computeShockEvent(buildDataset(presetId), 'flex_alert');
      assert.equal(e.movedKWh, 0);
      assert.match(describeReplan(e), /^Nothing needs to move/);
    }
  });

  test('a user-edited plan is what "current plan" means', () => {
    const ds = buildDataset('winter_weekday');
    const e = computeShockEvent(ds, 'flex_alert', buildBaselinePlacements(ds));
    near(e.keep.billUSD, e.naive.billUSD, 'baseline plan costs the naive bill');
    assert.match(describeReplan(e), /^Moves EV Charger, .*\. Compared with your current plan, this saves \$15\.41 and cuts 7\.39 kg CO2\.$/);
  });

  test('extra cost of an outage plan is stated, not hidden', () => {
    const e = computeShockEvent(buildDataset('winter_weekday'), 'evening_outage');
    assert.ok(e.replanGainUSD < 0);
    assert.match(describeReplan(e), /this costs \$0\.07 more and adds \d\.\d\d kg CO2\. Battery at 21:00 is 6\.52 kWh instead of 4\.62 kWh\.$/);
  });

  test('a re-plan that costs more always says what it buys, or says to keep the current plan', () => {
    let traded = 0;
    let worse = 0;
    for (const presetId of PRESET_ORDER) {
      for (const lambda of [0, 0.25, 0.6, 0.7, 2.5]) {
        for (const prices of [null, [0.1, 0.04], [0.2, 0.2], [0.32, 0.08]]) {
          const tariff = prices && Array.from({ length: 24 }, (_, h) =>
            h >= 16 && h < 21 ? prices[0] : h < 6 ? prices[1] : prices[1] + (prices[0] - prices[1]) * 0.3
          );
          const ds = buildDataset(presetId, { lambda, tariff });
          for (const id of ['flex_alert', 'heavy_cloud']) {
            const e = computeShockEvent(ds, id);
            const bill = e.replan.billUSD - e.keep.billUSD;
            const carbon = e.replan.carbonKG - e.keep.carbonKG;
            const text = describeReplan(e);
            if (bill >= 0.005 && carbon <= -0.005) {
              traded++;
              assert.match(text, /costs \$\d+\.\d\d more and cuts \d+\.\d\d kg CO2\.$/);
            } else if (bill >= 0.005) {
              worse++;
              assert.match(text, /Your current plan is the better choice here\.$/);
            } else {
              assert.doesNotMatch(text, /better choice/);
            }
          }
        }
      }
    }
    assert.ok(traded > 0 && worse > 0, 'both cases really occur, so this test can fail');
  });

  test('at slider extremes the blackout plan still survives and every load is delivered', () => {
    for (const presetId of PRESET_ORDER) {
      for (const lambda of LAMBDAS) {
        for (const [peak, off] of [[0.1, 0.2], [0.1, 0.04], [0.5, 0.04], [0.5, 0.2]]) {
          const tariff = Array.from({ length: 24 }, (_, h) => (h >= 16 && h < 21 ? peak : h < 6 ? off : off + (peak - off) * 0.3));
          const e = computeShockEvent(buildDataset(presetId, { lambda, tariff }), 'evening_outage');
          assert.equal(e.replan.outage.survives, true);
          near(e.replan.outage.blockedKWh, 0, 'blocked');
          near(e.naive.outage.neverDeliveredKWh, 0, 'never delivered');
        }
      }
    }
  });

  test('a load the greedy scheduler drops is disclosed', () => {
    assert.deepEqual(computeShockEvent(buildDataset('winter_weekday', { lambda: 0.7 }), 'normal').unscheduled, ['Pool Pump']);
    for (const e of computeShockComparison(buildDataset('winter_weekday')).events) assert.deepEqual(e.unscheduled, []);
  });

  test('hourly load shift nets to zero when every load is scheduled', () => {
    for (const presetId of PRESET_ORDER) {
      for (const e of computeShockComparison(buildDataset(presetId)).events) near(total(e.loadShiftKW), 0, e.id);
    }
  });
});

describe('display helpers', () => {
  test('clock, duration, money and signed text', () => {
    assert.equal(formatClock(18.75), '18:45');
    assert.equal(formatClock(19.9999), '20:00');
    assert.equal(formatClock(24), '00:00');
    assert.equal(formatDuration(1.75), '1 h 45 min');
    assert.equal(formatDuration(4), '4 h');
    assert.equal(formatDuration(0.5), '30 min');
    assert.equal(formatMoney(-0.001), '$0.00');
    assert.equal(formatMoney(-1.5), '-$1.50');
    assert.equal(formatSigned(-7.39, 'kg'), '-7.39 kg');
    assert.equal(formatSigned(2, 'kg'), '+2.00 kg');
    assert.equal(formatSigned(-0.001, 'kg'), '0.00 kg');
  });

  test('run hours group into ranges', () => {
    const a = new Array(24).fill(0);
    assert.equal(formatRunHours(a), 'not scheduled');
    a[0] = a[1] = a[23] = 1;
    assert.equal(formatRunHours(a), '00:00-02:00, 23:00-24:00');
  });
});

describe('published numbers', () => {
  test('README shock table matches the live engine', () => {
    const readme = read('README.md');
    for (const presetId of PRESET_ORDER) {
      for (const e of computeShockComparison(buildDataset(presetId)).events) {
        const evening = e.gridDown
          ? (e.naive.outage.blockedKWh + e.naive.outage.criticalUnservedKWh).toFixed(2) + ' kWh cut off, now 0.00'
          : e.peakShavedKWh.toFixed(2) + ' kWh / ' + e.peakShavedKW.toFixed(2) + ' kW';
        const row = `| ${PRESETS[presetId].name} | ${e.name} | ${formatMoney(e.naive.billUSD)} | ${formatMoney(e.replan.billUSD)} | ${formatMoney(e.savingsProtectedUSD)} | ${evening} | ${formatSigned(e.carbonDeltaKG, 'kg')} |`;
        assert.ok(readme.includes(row), 'README is missing: ' + row);
      }
      const o = computeShockEvent(buildDataset(presetId), 'evening_outage');
      const row = `| ${PRESETS[presetId].name} | ${formatDuration(o.naive.outage.survivalHours)}, empty at ${formatClock(o.naive.outage.emptyAt)} | ${formatDuration(o.replan.outage.survivalHours)} | ${o.replan.outage.socStartKWh.toFixed(2)} kWh | ${o.replan.outage.socEndKWh.toFixed(2)} kWh |`;
      assert.ok(readme.includes(row), 'README is missing: ' + row);
    }
  });
});

describe('page wiring', () => {
  const HTML = read('index.html');
  const APP = read('src/app.js');
  const CSS = read('styles.css');
  const block = APP.slice(APP.indexOf('const shockNarrow'), APP.indexOf('// Forecast Uncertainty & Error-Budget Sensitivity Panel'));

  test('service worker v18 precaches shocks.js', () => {
    const sw = read('sw.js');
    assert.ok(sw.includes("'./src/engine/shocks.js'"));
    assert.ok(sw.includes("'v18-static'"));
    assert.ok(!sw.includes('v15-static'));
  });

  test('panel is inside main, which print hides, and has no print rule of its own', () => {
    const at = HTML.indexOf('id="section-shocks"');
    assert.ok(at > HTML.indexOf('<main') && at < HTML.indexOf('</main>'));
    const print = CSS.slice(CSS.indexOf('@media print'));
    assert.match(print, /body > \*:not\(\.print-shift-card\)\s*\{\s*display: none !important;/);
    assert.ok(!print.includes('shock-'));
    assert.ok(!read('print-card.js').includes('shocks.js'));
  });

  test('panel code never writes the plan, dataset or hash, and never recomputes the page', () => {
    assert.ok(block.length > 1000);
    assert.doesNotMatch(block, /state\.(placements|dataset|hash|optimizedResult|currentRows)\s*=[^=]/);
    assert.ok(!block.includes('recomputeAll'));
  });

  test('negative savings are relabeled as an extra cost, never shown as savings', () => {
    const tariff = Array.from({ length: 24 }, (_, h) => (h >= 16 && h < 21 ? 0.1 : h < 6 ? 0.2 : 0.17));
    const e = computeShockEvent(buildDataset('winter_weekday', { lambda: 0.6, tariff }), 'normal');
    assert.ok(e.savingsProtectedUSD < 0, 'the case is real');
    assert.ok(block.includes("worse ? 'Extra cost vs naive' : 'Savings protected'"));
    assert.match(CSS, /\.shock-metrics\.worse [^{]*\{\s*color: var\(--warning\)/);
  });

  test('innerHTML is only ever cleared', () => {
    for (const a of block.match(/innerHTML\s*=\s*[^;]+;/g)) assert.match(a, /innerHTML = '';/);
  });

  test('buttons are at least 44px with a visible focus ring', () => {
    assert.match(CSS, /\.shock-btn \{[^}]*min-height: 44px/);
    assert.match(CSS, /\.shock-inspect \{[^}]*min-height: 44px/);
    assert.match(CSS, /\.shock-inspect:focus-visible \{\s*outline:/);
  });
});
