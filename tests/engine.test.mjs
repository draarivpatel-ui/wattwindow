// WattWindow test suite: presets, constraints, energy balance, battery rules.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  PRESETS,
  PRESET_ORDER,
  DEFAULT_PRESET,
  APPLIANCES,
  BATTERY,
  BASE_LOAD_KW,
  HOURS,
  buildDataset,
  getPreset,
  mulberry32,
  hourIndex,
} from '../src/engine/presets.js';
import { validateSchedule, checkEnergyBalance, placementViolationReason, TOLERANCE } from '../src/engine/constraints.js';
import { optimize, evaluateBaseline, solveFlows, computeTelemetry, buildBaselinePlacements, compare } from '../src/engine/optimizer.js';

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------
describe('presets', () => {
  test('exactly 4 presets exist', () => {
    assert.equal(PRESET_ORDER.length, 4);
  });

  test('preset IDs match expected set', () => {
    assert.deepEqual([...PRESET_ORDER].sort(), ['cloudy_low_solar', 'ev_road_trip', 'summer_heatwave', 'winter_weekday']);
  });

  test('default preset is winter_weekday', () => {
    assert.equal(DEFAULT_PRESET, 'winter_weekday');
  });

  for (const id of PRESET_ORDER) {
    test(`preset ${id} has 24 tariff hours`, () => {
      assert.equal(PRESETS[id].tariff.length, 24);
    });
    test(`preset ${id} has 24 solar hours`, () => {
      assert.equal(PRESETS[id].solar.length, 24);
    });
    test(`preset ${id} has 24 carbon hours`, () => {
      assert.equal(PRESETS[id].carbon.length, 24);
    });
    test(`preset ${id} tariff values are positive`, () => {
      for (const t of PRESETS[id].tariff) assert.ok(t > 0, `tariff ${t} must be positive`);
    });
    test(`preset ${id} solar values are non-negative`, () => {
      for (const s of PRESETS[id].solar) assert.ok(s >= 0, `solar ${s} must be >= 0`);
    });
    test(`preset ${id} carbon values are positive`, () => {
      for (const c of PRESETS[id].carbon) assert.ok(c > 0, `carbon ${c} must be positive`);
    });
    test(`preset ${id} has a feed-in tariff`, () => {
      assert.ok(PRESETS[id].feedIn > 0);
    });
    test(`preset ${id} has an EV target`, () => {
      assert.ok(PRESETS[id].evTargetKWh > 0);
    });
    test(`preset ${id} has a seed`, () => {
      assert.ok(Number.isInteger(PRESETS[id].seed));
    });
  }

  test('EV road trip preset has 56 kWh target', () => {
    assert.equal(PRESETS.ev_road_trip.evTargetKWh, 56);
  });

  test('other presets have 40 kWh EV target', () => {
    assert.equal(PRESETS.winter_weekday.evTargetKWh, 40);
    assert.equal(PRESETS.summer_heatwave.evTargetKWh, 40);
    assert.equal(PRESETS.cloudy_low_solar.evTargetKWh, 40);
  });

  test('summer preset has higher peak price than winter', () => {
    const summerPeak = Math.max(...PRESETS.summer_heatwave.tariff);
    const winterPeak = Math.max(...PRESETS.winter_weekday.tariff);
    assert.ok(summerPeak > winterPeak);
  });

  test('cloudy preset has less total solar than winter', () => {
    const cloudyTotal = PRESETS.cloudy_low_solar.solar.reduce((a, b) => a + b, 0);
    const winterTotal = PRESETS.winter_weekday.solar.reduce((a, b) => a + b, 0);
    assert.ok(cloudyTotal < winterTotal);
  });

  test('summer preset has more total solar than winter', () => {
    const summerTotal = PRESETS.summer_heatwave.solar.reduce((a, b) => a + b, 0);
    const winterTotal = PRESETS.winter_weekday.solar.reduce((a, b) => a + b, 0);
    assert.ok(summerTotal > winterTotal);
  });

  test('getPreset throws on unknown id', () => {
    assert.throws(() => getPreset('nonexistent'));
  });

  test('winter tariff has peak at 0.32 during 16-21', () => {
    for (let h = 16; h < 21; h++) {
      assert.equal(PRESETS.winter_weekday.tariff[h], 0.32);
    }
  });

  test('winter tariff has off-peak 0.08 before 06:00', () => {
    for (let h = 0; h < 6; h++) {
      assert.equal(PRESETS.winter_weekday.tariff[h], 0.08);
    }
  });
});

// ---------------------------------------------------------------------------
// Battery constants
// ---------------------------------------------------------------------------
describe('battery constants', () => {
  test('capacity is 10 kWh', () => {
    assert.equal(BATTERY.capacityKWh, 10);
  });
  test('max charge is 5 kW', () => {
    assert.equal(BATTERY.maxChargeKW, 5);
  });
  test('max discharge is 5 kW', () => {
    assert.equal(BATTERY.maxDischargeKW, 5);
  });
  test('round trip efficiency is 0.9', () => {
    assert.equal(BATTERY.roundTripEfficiency, 0.9);
  });
  test('etaC is sqrt(0.9)', () => {
    assert.ok(Math.abs(BATTERY.etaC - Math.sqrt(0.9)) < 1e-12);
  });
  test('etaD is sqrt(0.9)', () => {
    assert.ok(Math.abs(BATTERY.etaD - Math.sqrt(0.9)) < 1e-12);
  });
  test('etaC * etaD equals 0.9', () => {
    assert.ok(Math.abs(BATTERY.etaC * BATTERY.etaD - 0.9) < 1e-12);
  });
});

// ---------------------------------------------------------------------------
// Appliance constants
// ---------------------------------------------------------------------------
describe('appliance constants', () => {
  test('exactly 5 flexible appliances', () => {
    assert.equal(APPLIANCES.length, 5);
  });
  test('EV has 7.2 kW max', () => {
    const ev = APPLIANCES.find((a) => a.id === 'ev');
    assert.equal(ev.maxKW, 7.2);
  });
  test('EV target is 40 kWh', () => {
    const ev = APPLIANCES.find((a) => a.id === 'ev');
    assert.equal(ev.energyKWh, 40);
  });
  test('EV deadline is hour 7', () => {
    const ev = APPLIANCES.find((a) => a.id === 'ev');
    assert.equal(ev.deadlineHour, 7);
  });
  test('EV is splittable', () => {
    const ev = APPLIANCES.find((a) => a.id === 'ev');
    assert.equal(ev.type, 'splittable');
  });
  test('dishwasher is 1.5 kW for 1 hour', () => {
    const d = APPLIANCES.find((a) => a.id === 'dishwasher');
    assert.equal(d.powerKW, 1.5);
    assert.equal(d.durationHours, 1);
  });
  test('dishwasher window is 18-24', () => {
    const d = APPLIANCES.find((a) => a.id === 'dishwasher');
    assert.deepEqual(d.windows, [[18, 24]]);
  });
  test('laundry is 1.0 kW for 2 hours', () => {
    const l = APPLIANCES.find((a) => a.id === 'laundry');
    assert.equal(l.powerKW, 1.0);
    assert.equal(l.durationHours, 2);
  });
  test('laundry window is 8-20', () => {
    const l = APPLIANCES.find((a) => a.id === 'laundry');
    assert.deepEqual(l.windows, [[8, 20]]);
  });
  test('pool pump is 1.0 kW for 6 hours', () => {
    const p = APPLIANCES.find((a) => a.id === 'pool_pump');
    assert.equal(p.powerKW, 1.0);
    assert.equal(p.durationHours, 6);
  });
  test('pool pump window is 9-17', () => {
    const p = APPLIANCES.find((a) => a.id === 'pool_pump');
    assert.deepEqual(p.windows, [[9, 17]]);
  });
  test('water heater is 4.0 kW for 3 hours', () => {
    const w = APPLIANCES.find((a) => a.id === 'water_heater');
    assert.equal(w.powerKW, 4.0);
    assert.equal(w.durationHours, 3);
  });
  test('water heater has two windows', () => {
    const w = APPLIANCES.find((a) => a.id === 'water_heater');
    assert.equal(w.windows.length, 2);
    assert.deepEqual(w.windows[0], [0, 6]);
    assert.deepEqual(w.windows[1], [10, 15]);
  });
  test('base load is 0.4 kW', () => {
    assert.equal(BASE_LOAD_KW, 0.4);
  });
  test('all non-EV appliances are non-splittable blocks', () => {
    for (const a of APPLIANCES) {
      if (a.id !== 'ev') assert.equal(a.type, 'block', `${a.id} should be block`);
    }
  });
  test('baseline starts match spec', () => {
    const ev = APPLIANCES.find((a) => a.id === 'ev');
    const d = APPLIANCES.find((a) => a.id === 'dishwasher');
    const l = APPLIANCES.find((a) => a.id === 'laundry');
    const w = APPLIANCES.find((a) => a.id === 'water_heater');
    const p = APPLIANCES.find((a) => a.id === 'pool_pump');
    assert.equal(ev.baselineStart, 18);
    assert.equal(d.baselineStart, 19);
    assert.equal(l.baselineStart, 17);
    assert.equal(w.baselineStart, 17);
    assert.equal(p.baselineStart, 11);
  });
});

// ---------------------------------------------------------------------------
// mulberry32 PRNG
// ---------------------------------------------------------------------------
describe('mulberry32 PRNG', () => {
  test('same seed produces same sequence', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 100; i++) {
      assert.equal(a(), b());
    }
  });
  test('different seeds produce different sequences', () => {
    const a = mulberry32(1);
    const b = mulberry32(2);
    const seqA = Array.from({ length: 10 }, () => a());
    const seqB = Array.from({ length: 10 }, () => b());
    assert.notDeepEqual(seqA, seqB);
  });
  test('values are in [0, 1)', () => {
    const rng = mulberry32(123);
    for (let i = 0; i < 1000; i++) {
      const v = rng();
      assert.ok(v >= 0 && v < 1, `value ${v} out of range`);
    }
  });
  test('deterministic across runs', () => {
    const first = Array.from({ length: 50 }, mulberry32(999));
    const second = Array.from({ length: 50 }, mulberry32(999));
    assert.deepEqual(first, second);
  });
});

// ---------------------------------------------------------------------------
// hourIndex
// ---------------------------------------------------------------------------
describe('hourIndex', () => {
  test('hour 0 maps to 0', () => assert.equal(hourIndex(0), 0));
  test('hour 23 maps to 23', () => assert.equal(hourIndex(23), 23));
  test('hour 24 maps to 0', () => assert.equal(hourIndex(24), 0));
  test('hour 25 maps to 1', () => assert.equal(hourIndex(25), 1));
  test('hour 31 maps to 7', () => assert.equal(hourIndex(31), 7));
  test('hour 48 maps to 0', () => assert.equal(hourIndex(48), 0));
  test('negative hour -1 maps to 23', () => assert.equal(hourIndex(-1), 23));
});

// ---------------------------------------------------------------------------
// buildDataset
// ---------------------------------------------------------------------------
describe('buildDataset', () => {
  test('returns dataset with preset values', () => {
    const ds = buildDataset('winter_weekday');
    assert.equal(ds.presetId, 'winter_weekday');
    assert.equal(ds.tariff.length, 24);
    assert.equal(ds.solar.length, 24);
    assert.equal(ds.carbon.length, 24);
  });
  test('lambda defaults to 0', () => {
    const ds = buildDataset('winter_weekday');
    assert.equal(ds.lambda, 0);
  });
  test('lambda override works', () => {
    const ds = buildDataset('winter_weekday', { lambda: 0.5 });
    assert.equal(ds.lambda, 0.5);
  });
  test('tariff override works', () => {
    const custom = new Array(24).fill(0.10);
    const ds = buildDataset('winter_weekday', { tariff: custom });
    assert.deepEqual(ds.tariff, custom);
  });
  test('evTargetKWh override works', () => {
    const ds = buildDataset('winter_weekday', { evTargetKWh: 56 });
    assert.equal(ds.evTargetKWh, 56);
  });
  test('battery is copied from constants', () => {
    const ds = buildDataset('winter_weekday');
    assert.equal(ds.battery.capacityKWh, 10);
    assert.equal(ds.battery.maxChargeKW, 5);
  });
  test('appliances are copied', () => {
    const ds = buildDataset('winter_weekday');
    assert.equal(ds.appliances.length, 5);
  });
  test('throws on unknown preset', () => {
    assert.throws(() => buildDataset('nope'));
  });
});

// ---------------------------------------------------------------------------
// Energy balance across all presets (baseline + optimized)
// ---------------------------------------------------------------------------
describe('energy balance', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: baseline energy balance holds every hour`, () => {
      const ds = buildDataset(presetId);
      const { rows } = evaluateBaseline(ds);
      for (const row of rows) {
        assert.ok(checkEnergyBalance(row), `hour ${row.hour} balance violated`);
      }
    });

    test(`${presetId}: optimized energy balance holds every hour`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        assert.ok(checkEnergyBalance(row), `hour ${row.hour} balance violated`);
      }
    });

    test(`${presetId}: baseline balance within 1e-6 tolerance`, () => {
      const ds = buildDataset(presetId);
      const { rows } = evaluateBaseline(ds);
      for (const row of rows) {
        const lhs = row.solarKW + row.batteryDischargeKW + row.gridImportKW;
        const rhs = row.totalLoadKW + row.batteryChargeKW + row.gridExportKW;
        assert.ok(Math.abs(lhs - rhs) <= 1e-6, `hour ${row.hour}: |${lhs} - ${rhs}| > 1e-6`);
      }
    });

    test(`${presetId}: optimized balance within 1e-6 tolerance`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        const lhs = row.solarKW + row.batteryDischargeKW + row.gridImportKW;
        const rhs = row.totalLoadKW + row.batteryChargeKW + row.gridExportKW;
        assert.ok(Math.abs(lhs - rhs) <= 1e-6, `hour ${row.hour}: |${lhs} - ${rhs}| > 1e-6`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Battery constraints across all presets
// ---------------------------------------------------------------------------
describe('battery constraints', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: optimized SoC within [0,100] every hour`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        assert.ok(row.batterySocPct >= -TOLERANCE, `hour ${row.hour}: SoC ${row.batterySocPct} < 0`);
        assert.ok(row.batterySocPct <= 100 + TOLERANCE, `hour ${row.hour}: SoC ${row.batterySocPct} > 100`);
      }
    });

    test(`${presetId}: baseline SoC within [0,100] every hour`, () => {
      const ds = buildDataset(presetId);
      const { rows } = evaluateBaseline(ds);
      for (const row of rows) {
        assert.ok(row.batterySocPct >= -TOLERANCE, `hour ${row.hour}: SoC ${row.batterySocPct} < 0`);
        assert.ok(row.batterySocPct <= 100 + TOLERANCE, `hour ${row.hour}: SoC ${row.batterySocPct} > 100`);
      }
    });

    test(`${presetId}: no simultaneous charge and discharge (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        const both = row.batteryChargeKW > TOLERANCE && row.batteryDischargeKW > TOLERANCE;
        assert.ok(!both, `hour ${row.hour}: charge=${row.batteryChargeKW} discharge=${row.batteryDischargeKW}`);
      }
    });

    test(`${presetId}: no simultaneous charge and discharge (baseline)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = evaluateBaseline(ds);
      for (const row of rows) {
        const both = row.batteryChargeKW > TOLERANCE && row.batteryDischargeKW > TOLERANCE;
        assert.ok(!both, `hour ${row.hour}: charge=${row.batteryChargeKW} discharge=${row.batteryDischargeKW}`);
      }
    });

    test(`${presetId}: charge never exceeds 5 kW (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        assert.ok(row.batteryChargeKW <= 5 + TOLERANCE, `hour ${row.hour}: charge ${row.batteryChargeKW} > 5`);
      }
    });

    test(`${presetId}: discharge never exceeds 5 kW (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        assert.ok(row.batteryDischargeKW <= 5 + TOLERANCE, `hour ${row.hour}: discharge ${row.batteryDischargeKW} > 5`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Zero grid arbitrage
// ---------------------------------------------------------------------------
describe('zero grid arbitrage', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: export only from solar or battery (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        const maxExport = row.solarKW + row.batteryDischargeKW;
        assert.ok(
          row.gridExportKW <= maxExport + TOLERANCE,
          `hour ${row.hour}: export ${row.gridExportKW} > solar+discharge ${maxExport}`
        );
      }
    });

    test(`${presetId}: export only from solar or battery (baseline)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = evaluateBaseline(ds);
      for (const row of rows) {
        const maxExport = row.solarKW + row.batteryDischargeKW;
        assert.ok(
          row.gridExportKW <= maxExport + TOLERANCE,
          `hour ${row.hour}: export ${row.gridExportKW} > solar+discharge ${maxExport}`
        );
      }
    });

    test(`${presetId}: import and export never both positive (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        const both = row.gridImportKW > TOLERANCE && row.gridExportKW > TOLERANCE;
        assert.ok(!both, `hour ${row.hour}: import=${row.gridImportKW} export=${row.gridExportKW}`);
      }
    });
  }
});

// ---------------------------------------------------------------------------
// EV constraints
// ---------------------------------------------------------------------------
describe('EV constraints', () => {
  for (const presetId of PRESET_ORDER) {
    const ds = buildDataset(presetId);
    const target = ds.evTargetKWh;

    test(`${presetId}: optimized EV meets ${target} kWh by 07:00`, () => {
      const { rows } = optimize(ds);
      let energy = 0;
      for (const row of rows) {
        const h = row.hour;
        if (h >= 17 || h < 7) energy += row.evKW;
      }
      assert.ok(energy >= target - TOLERANCE, `EV delivered ${energy} kWh, need ${target}`);
    });

    test(`${presetId}: optimized EV never exceeds 7.2 kW in any hour`, () => {
      const { rows } = optimize(ds);
      for (const row of rows) {
        assert.ok(row.evKW <= 7.2 + TOLERANCE, `hour ${row.hour}: EV ${row.evKW} > 7.2`);
      }
    });

    test(`${presetId}: optimized EV only charges within 17:00-07:00 window`, () => {
      const { rows } = optimize(ds);
      for (const row of rows) {
        if (row.evKW > TOLERANCE) {
          const h = row.hour;
          const inWindow = h >= 17 || h < 7;
          assert.ok(inWindow, `hour ${row.hour}: EV charging ${row.evKW} kW outside window`);
        }
      }
    });
  }

  test('ev_road_trip: optimized EV meets 56 kWh by 07:00', () => {
    const ds = buildDataset('ev_road_trip');
    const { rows } = optimize(ds);
    let energy = 0;
    for (const row of rows) {
      const h = row.hour;
      if (h >= 17 || h < 7) energy += row.evKW;
    }
    assert.ok(energy >= 56 - TOLERANCE, `EV delivered ${energy} kWh, need 56`);
  });
});

// ---------------------------------------------------------------------------
// Non-splittable block window constraints
// ---------------------------------------------------------------------------
describe('block window constraints', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: optimized blocks are within windows`, () => {
      const ds = buildDataset(presetId);
      const { rows, violations } = optimize(ds);
      const blockViolations = violations.filter((v) => v.includes('outside allowed windows'));
      assert.equal(blockViolations.length, 0, `violations: ${blockViolations.join('; ')}`);
    });

    test(`${presetId}: dishwasher runs exactly 1 hour (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      const hours = rows.filter((r) => r.dishwasherKW > TOLERANCE).length;
      assert.equal(hours, 1);
    });

    test(`${presetId}: laundry runs exactly 2 hours (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      const hours = rows.filter((r) => r.laundryKW > TOLERANCE).length;
      assert.equal(hours, 2);
    });

    test(`${presetId}: pool pump runs exactly 6 hours (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      const hours = rows.filter((r) => r.poolPumpKW > TOLERANCE).length;
      assert.equal(hours, 6);
    });

    test(`${presetId}: water heater runs exactly 3 hours (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      const hours = rows.filter((r) => r.waterHeaterKW > TOLERANCE).length;
      assert.equal(hours, 3);
    });

    test(`${presetId}: dishwasher within 18-24 (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        if (row.dishwasherKW > TOLERANCE) {
          assert.ok(row.hour >= 18 && row.hour < 24, `dishwasher at hour ${row.hour}`);
        }
      }
    });

    test(`${presetId}: laundry within 8-20 (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        if (row.laundryKW > TOLERANCE) {
          assert.ok(row.hour >= 8 && row.hour < 20, `laundry at hour ${row.hour}`);
        }
      }
    });

    test(`${presetId}: pool pump within 9-17 (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        if (row.poolPumpKW > TOLERANCE) {
          assert.ok(row.hour >= 9 && row.hour < 17, `pool pump at hour ${row.hour}`);
        }
      }
    });

    test(`${presetId}: water heater within 0-6 or 10-15 (optimized)`, () => {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      for (const row of rows) {
        if (row.waterHeaterKW > TOLERANCE) {
          const h = row.hour;
          const inWindow = (h >= 0 && h < 6) || (h >= 10 && h < 15);
          assert.ok(inWindow, `water heater at hour ${h}`);
        }
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Optimized strictly beats baseline on all 4 presets
// ---------------------------------------------------------------------------
describe('optimized beats baseline', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: optimized cost < baseline cost`, () => {
      const ds = buildDataset(presetId);
      const { baseline, optimized } = compare(ds);
      assert.ok(
        optimized.telemetry.billUSD < baseline.telemetry.billUSD,
        `optimized $${optimized.telemetry.billUSD.toFixed(4)} !< baseline $${baseline.telemetry.billUSD.toFixed(4)}`
      );
    });

    test(`${presetId}: optimized peak import <= baseline peak import`, () => {
      const ds = buildDataset(presetId);
      const { baseline, optimized } = compare(ds);
      assert.ok(
        optimized.telemetry.peakImportKW <= baseline.telemetry.peakImportKW + TOLERANCE,
        `optimized peak ${optimized.telemetry.peakImportKW} > baseline peak ${baseline.telemetry.peakImportKW}`
      );
    });

    test(`${presetId}: optimized objective <= baseline objective`, () => {
      const ds = buildDataset(presetId);
      const { baseline, optimized } = compare(ds);
      assert.ok(optimized.objective <= baseline.objective + 1e-9);
    });

    test(`${presetId}: bill savings are positive`, () => {
      const ds = buildDataset(presetId);
      const { baseline, optimized } = compare(ds);
      const savings = baseline.telemetry.billUSD - optimized.telemetry.billUSD;
      assert.ok(savings > 0, `savings ${savings} not positive`);
    });
  }
});

// ---------------------------------------------------------------------------
// validateSchedule detection
// ---------------------------------------------------------------------------
describe('validateSchedule', () => {
  test('valid optimized schedule has zero violations', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const violations = validateSchedule(rows, ds);
    assert.equal(violations.length, 0, violations.join('; '));
  });

  test('detects energy balance violation', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const corrupted = rows.map((r) => ({ ...r }));
    corrupted[0].gridImportKW += 5; // break balance
    const violations = validateSchedule(corrupted, ds);
    assert.ok(violations.some((v) => v.includes('energy balance')));
  });

  test('detects SoC out of bounds', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const corrupted = rows.map((r) => ({ ...r }));
    corrupted[5].batterySocPct = 150;
    const violations = validateSchedule(corrupted, ds);
    assert.ok(violations.some((v) => v.includes('SoC')));
  });

  test('detects simultaneous charge and discharge', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const corrupted = rows.map((r) => ({ ...r }));
    corrupted[3].batteryChargeKW = 2;
    corrupted[3].batteryDischargeKW = 2;
    const violations = validateSchedule(corrupted, ds);
    assert.ok(violations.some((v) => v.includes('simultaneous')));
  });

  test('detects grid arbitrage', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const corrupted = rows.map((r) => ({ ...r }));
    // Hour with no solar and no discharge but large export
    corrupted[2].gridExportKW = 10;
    corrupted[2].solarKW = 0;
    corrupted[2].batteryDischargeKW = 0;
    const violations = validateSchedule(corrupted, ds);
    assert.ok(violations.some((v) => v.includes('arbitrage') || v.includes('export')));
  });

  test('detects EV under-target', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const corrupted = rows.map((r) => ({ ...r, evKW: 0 }));
    const violations = validateSchedule(corrupted, ds);
    assert.ok(violations.some((v) => v.includes('EV') || v.includes('ev')));
  });

  test('detects impossible flat SoC trajectory (constant 50% with nonzero charge)', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    // Corrupt: set all SoC to 50% (flat) but leave charge/discharge nonzero.
    // A flat SoC with nonzero charge/discharge violates round-trip physics.
    const corrupted = rows.map((r) => ({ ...r, batterySocPct: 50 }));
    // Ensure at least one hour has nonzero charge or discharge
    corrupted[12].batteryChargeKW = 2.0;
    corrupted[12].batteryDischargeKW = 0;
    const violations = validateSchedule(corrupted, ds);
    assert.ok(
      violations.some((v) => v.includes('SoC trajectory')),
      `Expected SoC trajectory violation, got: ${violations.join('; ')}`
    );
  });

  test('valid optimized schedule passes SoC trajectory check', () => {
    for (const presetId of PRESET_ORDER) {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      const violations = validateSchedule(rows, ds);
      const socViolations = violations.filter((v) => v.includes('SoC trajectory'));
      assert.equal(socViolations.length, 0, `${presetId}: ${socViolations.join('; ')}`);
    }
  });

  test('EV charging at hour 7 triggers window violation (half-open [17,31))', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    // Corrupt: add 7.2 kW EV charging at hour 7 (outside half-open window)
    const corrupted = rows.map((r) => ({ ...r }));
    corrupted[7].evKW = 7.2;
    // Fix energy balance for hour 7 by adding import
    corrupted[7].gridImportKW += 7.2;
    const violations = validateSchedule(corrupted, ds);
    assert.ok(
      violations.some((v) => v.includes('EV') && v.includes('hour 7') && v.includes('outside allowed window')),
      `Expected EV hour-7 window violation, got: ${violations.join('; ')}`
    );
  });

  test('EV charging at hour 6 is within window (half-open [17,31) includes 0..6)', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    // Hour 6 should be valid (0..6 are in [17, 31) wrap-around)
    const corrupted = rows.map((r) => ({ ...r }));
    // Clear all EV, then put 7.2 at hour 6 only, and enough elsewhere to meet target
    for (let h = 0; h < 24; h++) corrupted[h].evKW = 0;
    // Put charging at hours 17-23 and 0-6 to meet 40 kWh target
    // 7.2 kW * 6 hours = 43.2 kWh, enough
    for (let h = 0; h < 6; h++) {
      corrupted[h].evKW = 7.2;
      corrupted[h].gridImportKW += 7.2;
    }
    const violations = validateSchedule(corrupted, ds);
    const evWindowViolations = violations.filter((v) => v.includes('EV') && v.includes('outside allowed window'));
    assert.equal(evWindowViolations.length, 0, `Hour 0-5 should be in window: ${evWindowViolations.join('; ')}`);
  });
});

// ---------------------------------------------------------------------------
// placementViolationReason
// ---------------------------------------------------------------------------
describe('placementViolationReason', () => {
  const ds = buildDataset('winter_weekday');
  const dishwasher = ds.appliances.find((a) => a.id === 'dishwasher');
  const waterHeater = ds.appliances.find((a) => a.id === 'water_heater');

  test('dishwasher at 19 is valid', () => {
    assert.equal(placementViolationReason(dishwasher, 19, ds), null);
  });
  test('dishwasher at 12 is invalid', () => {
    assert.ok(placementViolationReason(dishwasher, 12, ds) !== null);
  });
  test('dishwasher at 23 is valid', () => {
    assert.equal(placementViolationReason(dishwasher, 23, ds), null);
  });
  test('dishwasher at 17 is invalid', () => {
    assert.ok(placementViolationReason(dishwasher, 17, ds) !== null);
  });
  test('water heater at 0 is valid', () => {
    assert.equal(placementViolationReason(waterHeater, 0, ds), null);
  });
  test('water heater at 3 is valid (0-6 window, 3h block: 3+3=6 <= 6)', () => {
    assert.equal(placementViolationReason(waterHeater, 3, ds), null);
  });
  test('water heater at 4 is invalid (4+3=7 > 6)', () => {
    assert.ok(placementViolationReason(waterHeater, 4, ds) !== null);
  });
  test('water heater at 10 is valid (10-15 window)', () => {
    assert.equal(placementViolationReason(waterHeater, 10, ds), null);
  });
  test('water heater at 12 is valid (12+3=15 <= 15)', () => {
    assert.equal(placementViolationReason(waterHeater, 12, ds), null);
  });
  test('water heater at 13 is invalid (13+3=16 > 15)', () => {
    assert.ok(placementViolationReason(waterHeater, 13, ds) !== null);
  });
  test('water heater at 17 is invalid (baseline position violates window)', () => {
    assert.ok(placementViolationReason(waterHeater, 17, ds) !== null);
  });
});

// ---------------------------------------------------------------------------
// Telemetry computation
// ---------------------------------------------------------------------------
describe('telemetry', () => {
  test('bill is sum of import*price minus export*feedIn', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const t = computeTelemetry(rows, ds);
    let expected = 0;
    for (const r of rows) {
      expected += r.gridImportKW * r.priceUSD - r.gridExportKW * r.feedInUSD;
    }
    assert.ok(Math.abs(t.billUSD - expected) < 1e-9);
  });

  test('carbon is sum of import*carbon minus export*carbon', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const t = computeTelemetry(rows, ds);
    let expected = 0;
    for (const r of rows) {
      expected += r.gridImportKW * r.carbonKG - r.gridExportKW * r.carbonKG;
    }
    assert.ok(Math.abs(t.carbonKG - expected) < 1e-9);
  });

  test('peak import is max import during 16-21', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const t = computeTelemetry(rows, ds);
    let expected = 0;
    for (const r of rows) {
      if (r.hour >= 16 && r.hour < 21) {
        expected = Math.max(expected, r.gridImportKW);
      }
    }
    assert.ok(Math.abs(t.peakImportKW - expected) < 1e-9);
  });

  test('annualized bill is daily * 365', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const t = computeTelemetry(rows, ds);
    assert.ok(Math.abs(t.annualizedBillUSD - t.billUSD * 365) < 1e-6);
  });

  test('annualized carbon is daily * 365', () => {
    const ds = buildDataset('winter_weekday');
    const { rows } = optimize(ds);
    const t = computeTelemetry(rows, ds);
    assert.ok(Math.abs(t.annualizedCarbonKG - t.carbonKG * 365) < 1e-6);
  });

  test('solar self-consumption is between 0 and 100', () => {
    for (const presetId of PRESET_ORDER) {
      const ds = buildDataset(presetId);
      const { rows } = optimize(ds);
      const t = computeTelemetry(rows, ds);
      assert.ok(t.solarSelfConsumptionPct >= 0 && t.solarSelfConsumptionPct <= 100);
    }
  });
});
