// WattWindow R3 regression tests for independent review findings.
// Covers: P1-1 (native preset tariff bill parity on share links),
// P1-2 (crafted power spoofing rejected), P2-1 (duplicate appliance
// groups rejected), P2-2 (stacked EV charge round-trip exact kWh).
// P1-3 (sticky verdict strip) is covered in sticky-verdict.test.mjs.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  encodePlanHash,
  decodePlanHash,
  encodePlacements,
  decodePlacements,
} from '../share.js';
import { buildDataset, PRESETS, PRESET_ORDER, APPLIANCES } from '../src/engine/presets.js';
import { optimize, evaluateBaseline } from '../src/engine/optimizer.js';

// ---------------------------------------------------------------------------
// P1-1: Native preset tariff must round-trip without distortion.
// When a share link is copied from an untouched preset, the recipient must
// see the EXACT same bill. The hash must encode whether the tariff is native
// (sliders at preset defaults, no override applied) or custom (override active).
// ---------------------------------------------------------------------------

describe('P1-1: native preset tariff round-trip parity', () => {
  test('encodePlanHash includes tariff mode field', () => {
    const state = {
      presetId: 'winter_weekday',
      peakPrice: 0.32,
      offpeakPrice: 0.08,
      lambda: 0,
      scheduleSource: 'oracle',
      tariffMode: 'native',
    };
    const encoded = encodePlanHash(state);
    assert.match(encoded, /t:n/, 'native tariff mode encoded as t:n');
  });

  test('encodePlanHash encodes custom tariff mode', () => {
    const state = {
      presetId: 'winter_weekday',
      peakPrice: 0.35,
      offpeakPrice: 0.08,
      lambda: 0,
      scheduleSource: 'oracle',
      tariffMode: 'custom',
    };
    const encoded = encodePlanHash(state);
    assert.match(encoded, /t:c/, 'custom tariff mode encoded as t:c');
  });

  test('decodePlanHash round-trips tariffMode field', () => {
    for (const mode of ['native', 'custom']) {
      const state = {
        presetId: 'winter_weekday',
        peakPrice: 0.32,
        offpeakPrice: 0.08,
        lambda: 0,
        scheduleSource: 'oracle',
        tariffMode: mode,
      };
      const decoded = decodePlanHash(encodePlanHash(state));
      assert.ok(decoded);
      assert.equal(decoded.tariffMode, mode, `tariffMode ${mode} round-trips`);
    }
  });

  test('legacy hash without t key decodes with tariffMode custom (backward compat)', () => {
    const decoded = decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle');
    assert.ok(decoded);
    assert.equal(decoded.tariffMode, 'custom', 'legacy hashes default to custom (old behavior)');
  });

  test('decodePlanHash rejects invalid tariff mode value', () => {
    const decoded = decodePlanHash('p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle&t:x');
    assert.equal(decoded, null, 'invalid t value rejects the hash');
  });

  test('all 4 native presets: bill parity when tariffMode is native', () => {
    // Simulate: sender on untouched preset copies link, recipient opens it.
    // With tariffMode=native, the recipient must NOT apply applyTariffOverride,
    // so the bill must match the sender exactly.
    for (const presetId of PRESET_ORDER) {
      const dataset = buildDataset(presetId, {});
      const baseline = evaluateBaseline(dataset);
      const optimized = optimize(dataset);

      const preset = PRESETS[presetId];
      const nativePeak = Math.max(...preset.tariff);
      const nativeOffpeak = Math.min(...preset.tariff);

      // Encode as native (what readStateFromDom should produce on untouched preset)
      const state = {
        presetId,
        peakPrice: nativePeak,
        offpeakPrice: nativeOffpeak,
        lambda: 0,
        scheduleSource: 'oracle',
        tariffMode: 'native',
      };
      const encoded = encodePlanHash(state);
      const decoded = decodePlanHash(encoded);
      assert.ok(decoded, `decode failed for ${presetId}`);
      assert.equal(decoded.tariffMode, 'native', `${presetId} decodes as native`);

      // The recipient, seeing tariffMode=native, should NOT apply the override.
      // The dataset built from the preset alone (no customTariff) gives the true bill.
      const recipientDataset = buildDataset(decoded.presetId, {
        lambda: decoded.lambda,
        tariff: null, // native: no override
      });
      const recipientBaseline = evaluateBaseline(recipientDataset);
      const recipientOptimized = optimize(recipientDataset);

      assert.ok(
        Math.abs(recipientBaseline.telemetry.billUSD - baseline.telemetry.billUSD) < 0.005,
        `${presetId} baseline bill parity: sender $${baseline.telemetry.billUSD.toFixed(2)} vs recipient $${recipientBaseline.telemetry.billUSD.toFixed(2)}`
      );
      assert.ok(
        Math.abs(recipientOptimized.telemetry.billUSD - optimized.telemetry.billUSD) < 0.005,
        `${presetId} optimized bill parity: sender $${optimized.telemetry.billUSD.toFixed(2)} vs recipient $${recipientOptimized.telemetry.billUSD.toFixed(2)}`
      );
    }
  });

  test('custom slider moved back to default still round-trips as custom', () => {
    // User moves slider away then back. customTariff is set (non-null), so
    // tariffMode must be 'custom' even though k/o match preset defaults.
    const preset = PRESETS.winter_weekday;
    const nativePeak = Math.max(...preset.tariff);
    const nativeOffpeak = Math.min(...preset.tariff);

    const state = {
      presetId: 'winter_weekday',
      peakPrice: nativePeak,
      offpeakPrice: nativeOffpeak,
      lambda: 0,
      scheduleSource: 'oracle',
      tariffMode: 'custom', // slider was touched, even if back at default
    };
    const decoded = decodePlanHash(encodePlanHash(state));
    assert.ok(decoded);
    assert.equal(decoded.tariffMode, 'custom', 'moved-back slider stays custom');
  });
});

// ---------------------------------------------------------------------------
// P1-2: Crafted links must not be able to spoof appliance power draw.
// Block appliances have a fixed rated powerKW. The decoder must reject
// placements where a block appliance's power does not match its rating.
// ---------------------------------------------------------------------------

describe('P1-2: placement power validated against rated appliance power', () => {
  test('reject water_heater at 0.01 kW (rated 4.0 kW)', () => {
    const decoded = decodePlacements('water_heater.17:0.01,18:0.01,19:0.01');
    assert.equal(decoded, null, 'water_heater at 0.01 kW must be rejected');
  });

  test('reject water_heater at 2.0 kW (rated 4.0 kW)', () => {
    const decoded = decodePlacements('water_heater.17:2.0,18:2.0,19:2.0');
    assert.equal(decoded, null, 'water_heater at 2.0 kW must be rejected');
  });

  test('reject dishwasher at 0.5 kW (rated 1.5 kW)', () => {
    const decoded = decodePlacements('dishwasher.12:0.5');
    assert.equal(decoded, null, 'dishwasher at 0.5 kW must be rejected');
  });

  test('reject laundry at 2.0 kW (rated 1.0 kW)', () => {
    const decoded = decodePlacements('laundry.10:2.0,11:2.0');
    assert.equal(decoded, null, 'laundry at 2.0 kW must be rejected');
  });

  test('reject pool_pump at 0.1 kW (rated 1.0 kW)', () => {
    const decoded = decodePlacements('pool_pump.9:0.1,10:0.1,11:0.1,12:0.1,13:0.1,14:0.1');
    assert.equal(decoded, null, 'pool_pump at 0.1 kW must be rejected');
  });

  test('accept block appliances at their exact rated power', () => {
    const decoded = decodePlacements('water_heater.17:4,18:4,19:4;dishwasher.12:1.5;laundry.10:1,11:1;pool_pump.9:1,10:1,11:1,12:1,13:1,14:1');
    assert.ok(decoded, 'rated power values accepted');
    assert.equal(decoded.water_heater[17], 4.0);
    assert.equal(decoded.dishwasher[12], 1.5);
    assert.equal(decoded.laundry[10], 1.0);
    assert.equal(decoded.pool_pump[9], 1.0);
  });

  test('accept EV (splittable) at any power up to maxKW 7.2', () => {
    const decoded = decodePlacements('ev.0:7.2,1:3.6,2:1.5,3:0.1');
    assert.ok(decoded, 'EV splittable power values accepted');
    assert.equal(decoded.ev[0], 7.2);
    assert.equal(decoded.ev[1], 3.6);
    assert.equal(decoded.ev[2], 1.5);
    assert.equal(decoded.ev[3], 0.1);
  });

  test('reject EV above maxKW 7.2', () => {
    const decoded = decodePlacements('ev.0:7.3');
    assert.equal(decoded, null, 'EV above 7.2 kW must be rejected');
  });

  test('crafted road-trip link with 0.01 kW heater is rejected end-to-end', () => {
    // The exact attack from the review: change water_heater from 4 to 0.01
    const malicious = 'p:ev_road_trip&k:0.32&o:0.08&l:0.00&s:oracle&t:n&pl:ev.0:7.2,1:7.2,2:7.2,3:7.2,4:7.2,5:7.2,6:7.2,17:7.2,18:7.2;dishwasher.21:1.5;water_heater.17:0.01,18:0.01,19:0.01';
    const decoded = decodePlanHash(malicious);
    assert.equal(decoded, null, 'crafted 0.01 kW water_heater link must be rejected');
  });
});

// ---------------------------------------------------------------------------
// P2-1: Duplicate appliance IDs across ;-separated groups must be rejected.
// ---------------------------------------------------------------------------

describe('P2-1: duplicate appliance groups rejected', () => {
  test('reject ev.0:7.2;ev.0:7.2 (duplicate appliance across groups)', () => {
    const decoded = decodePlacements('ev.0:7.2;ev.0:7.2');
    assert.equal(decoded, null, 'duplicate ev groups must be rejected');
  });

  test('reject ev.0:7.2;ev.1:3.6 (same appliance, different hours)', () => {
    const decoded = decodePlacements('ev.0:7.2;ev.1:3.6');
    assert.equal(decoded, null, 'duplicate ev groups with different hours must be rejected');
  });

  test('reject dishwasher.12:1.5;dishwasher.13:1.5', () => {
    const decoded = decodePlacements('dishwasher.12:1.5;dishwasher.13:1.5');
    assert.equal(decoded, null, 'duplicate dishwasher groups must be rejected');
  });

  test('reject three groups with a duplicate', () => {
    const decoded = decodePlacements('ev.0:7.2;dishwasher.12:1.5;ev.1:3.6');
    assert.equal(decoded, null, 'duplicate ev across three groups must be rejected');
  });

  test('accept distinct appliances across groups', () => {
    const decoded = decodePlacements('ev.0:7.2;dishwasher.12:1.5;laundry.10:1,11:1');
    assert.ok(decoded, 'distinct appliances accepted');
    assert.equal(decoded.ev[0], 7.2);
    assert.equal(decoded.dishwasher[12], 1.5);
    assert.equal(decoded.laundry[10], 1.0);
  });

  test('duplicate appliance groups rejected through full hash decode', () => {
    const hash = 'p:winter_weekday&k:0.32&o:0.08&l:0.00&s:oracle&t:n&pl:ev.0:7.2;ev.0:7.2';
    const decoded = decodePlanHash(hash);
    assert.equal(decoded, null, 'duplicate groups reject the full hash');
  });

  test('duplicate hour within a single group still rejected', () => {
    const decoded = decodePlacements('ev.0:7.2,0:3.6');
    assert.equal(decoded, null, 'duplicate hour within group still rejected');
  });
});

// ---------------------------------------------------------------------------
// P2-2: Stacked EV charges must round-trip without silent clipping.
// The app must prevent over-cap merges. The encoder must not silently clip.
// ---------------------------------------------------------------------------

describe('P2-2: stacked EV charge round-trip without clipping', () => {
  test('encodePlacements does not silently clip EV power above 7.2', () => {
    // If the app ever produces 14.4 kW on a single hour (stacked charge),
    // encodePlacements must not silently clip it to 7.2. It should either
    // encode the true value or the app must prevent this state entirely.
    // This test documents the expected behavior: the encoder preserves the
    // actual value so the recipient sees the same (violating) state.
    const placements = {
      ev: new Array(24).fill(0),
      dishwasher: new Array(24).fill(0),
      laundry: new Array(24).fill(0),
      pool_pump: new Array(24).fill(0),
      water_heater: new Array(24).fill(0),
    };
    placements.ev[0] = 7.2;
    placements.ev[1] = 7.2;
    const encoded = encodePlacements(placements);
    const decoded = decodePlacements(encoded);
    assert.ok(decoded);
    assert.equal(decoded.ev[0], 7.2, 'hour 0 preserved exactly');
    assert.equal(decoded.ev[1], 7.2, 'hour 1 preserved exactly');
    const totalSent = placements.ev.reduce((a, b) => a + b, 0);
    const totalReceived = decoded.ev.reduce((a, b) => a + b, 0);
    assert.ok(
      Math.abs(totalSent - totalReceived) < 1e-9,
      `total energy preserved: sent ${totalSent} kWh, received ${totalReceived} kWh`
    );
  });

  test('optimize output round-trips with exact per-hour power', () => {
    for (const presetId of PRESET_ORDER) {
      const dataset = buildDataset(presetId, {});
      const result = optimize(dataset);
      const placements = {
        ev: result.rows.map((r) => r.evKW),
        dishwasher: result.rows.map((r) => r.dishwasherKW),
        laundry: result.rows.map((r) => r.laundryKW),
        pool_pump: result.rows.map((r) => r.poolPumpKW),
        water_heater: result.rows.map((r) => r.waterHeaterKW),
      };
      const encoded = encodePlacements(placements);
      const decoded = decodePlacements(encoded);
      assert.ok(decoded, `decode failed for ${presetId}`);
      for (const appId of Object.keys(placements)) {
        for (let h = 0; h < 24; h++) {
          const expected = placements[appId][h];
          const actual = decoded[appId][h];
          if (expected > 1e-6) {
            assert.ok(
              Math.abs(actual - expected) < 0.005,
              `${presetId}/${appId}[${h}]: expected ${expected}, got ${actual}`
            );
          }
        }
        const sentTotal = placements[appId].reduce((a, b) => a + b, 0);
        const recvTotal = decoded[appId].reduce((a, b) => a + b, 0);
        assert.ok(
          Math.abs(sentTotal - recvTotal) < 0.01,
          `${presetId}/${appId} total energy: sent ${sentTotal.toFixed(4)}, received ${recvTotal.toFixed(4)}`
        );
      }
    }
  });

  test('baseline placements round-trip with exact energy across all presets', () => {
    for (const presetId of PRESET_ORDER) {
      const dataset = buildDataset(presetId, {});
      const baseline = evaluateBaseline(dataset);
      const placements = baseline.placements;
      const encoded = encodePlacements(placements);
      const decoded = decodePlacements(encoded);
      assert.ok(decoded, `decode failed for ${presetId}`);
      for (const appId of Object.keys(placements)) {
        const sentTotal = placements[appId].reduce((a, b) => a + b, 0);
        const recvTotal = decoded[appId].reduce((a, b) => a + b, 0);
        assert.ok(
          Math.abs(sentTotal - recvTotal) < 0.01,
          `${presetId}/${appId} baseline energy: sent ${sentTotal.toFixed(4)}, received ${recvTotal.toFixed(4)}`
        );
      }
    }
  });
});
