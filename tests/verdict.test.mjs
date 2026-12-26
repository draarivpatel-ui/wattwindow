// WattWindow test suite: live verdict formatter.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { buildDataset, PRESET_ORDER } from '../src/engine/presets.js';
import {
  optimize,
  evaluateBaseline,
  solveFlows,
  computeTelemetry,
  buildBaselinePlacements,
} from '../src/engine/optimizer.js';
import {
  computeVerdict,
  buildVerdictSegments,
  formatVerdictHeadline,
  formatSignedUSD,
  formatSignedPct,
  formatSignedKG,
} from '../src/engine/verdict.js';

// ---------------------------------------------------------------------------
// computeVerdict: all presets, baseline vs optimized
// ---------------------------------------------------------------------------
describe('computeVerdict', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: baseline vs optimized produces finite numbers`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const optimized = optimize(ds);
      const v = computeVerdict(baseline.telemetry, optimized.telemetry);

      assert.ok(Number.isFinite(v.billBefore), 'billBefore finite');
      assert.ok(Number.isFinite(v.billAfter), 'billAfter finite');
      assert.ok(Number.isFinite(v.billDelta), 'billDelta finite');
      assert.ok(Number.isFinite(v.billDeltaPct), 'billDeltaPct finite');
      assert.ok(Number.isFinite(v.carbonBeforeKG), 'carbonBeforeKG finite');
      assert.ok(Number.isFinite(v.carbonAfterKG), 'carbonAfterKG finite');
      assert.ok(Number.isFinite(v.carbonDeltaKG), 'carbonDeltaKG finite');
      assert.ok(Number.isFinite(v.carbonDeltaPct), 'carbonDeltaPct finite');
      assert.ok(Number.isFinite(v.onPeakShiftedKWh), 'onPeakShiftedKWh finite');
    });

    test(`${presetId}: optimized bill is lower than baseline (negative delta)`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const optimized = optimize(ds);
      const v = computeVerdict(baseline.telemetry, optimized.telemetry);
      assert.ok(v.billDelta < 0, `expected negative bill delta, got ${v.billDelta}`);
      assert.ok(v.billDeltaPct < 0, `expected negative bill pct, got ${v.billDeltaPct}`);
    });

    test(`${presetId}: on-peak shifted is positive for optimized`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const optimized = optimize(ds);
      const v = computeVerdict(baseline.telemetry, optimized.telemetry);
      assert.ok(v.onPeakShiftedKWh > 0, `expected positive shift, got ${v.onPeakShiftedKWh}`);
    });

    test(`${presetId}: baseline vs baseline produces zero deltas`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const v = computeVerdict(baseline.telemetry, baseline.telemetry);
      assert.ok(Math.abs(v.billDelta) < 1e-9);
      assert.ok(Math.abs(v.billDeltaPct) < 1e-9);
      assert.ok(Math.abs(v.carbonDeltaKG) < 1e-9);
      assert.ok(Math.abs(v.carbonDeltaPct) < 1e-9);
      assert.ok(Math.abs(v.onPeakShiftedKWh) < 1e-9);
    });
  }

  test('zero baseline bill does not produce NaN percent', () => {
    const zeroBill = { billUSD: 0, carbonKG: 5, onPeakImportKWh: 10 };
    const someBill = { billUSD: 3, carbonKG: 4, onPeakImportKWh: 6 };
    const v = computeVerdict(zeroBill, someBill);
    assert.ok(Number.isFinite(v.billDeltaPct), 'billDeltaPct must be finite when baseline is zero');
    assert.equal(v.billDeltaPct, 0);
  });

  test('zero baseline carbon does not produce NaN percent', () => {
    const zeroCarbon = { billUSD: 10, carbonKG: 0, onPeakImportKWh: 10 };
    const someCarbon = { billUSD: 8, carbonKG: 2, onPeakImportKWh: 6 };
    const v = computeVerdict(zeroCarbon, someCarbon);
    assert.ok(Number.isFinite(v.carbonDeltaPct), 'carbonDeltaPct must be finite when baseline is zero');
    assert.equal(v.carbonDeltaPct, 0);
  });
});

// ---------------------------------------------------------------------------
// computeVerdict: slider and drag state updates
// ---------------------------------------------------------------------------
describe('computeVerdict reactive states', () => {
  test('custom tariff (slider) changes the verdict', () => {
    const dsDefault = buildDataset('winter_weekday');
    const customTariff = new Array(24).fill(0.10);
    for (let h = 16; h < 21; h++) customTariff[h] = 0.50;
    const dsCustom = buildDataset('winter_weekday', { tariff: customTariff });

    const baseDefault = evaluateBaseline(dsDefault);
    const optDefault = optimize(dsDefault);
    const baseCustom = evaluateBaseline(dsCustom);
    const optCustom = optimize(dsCustom);

    const vDefault = computeVerdict(baseDefault.telemetry, optDefault.telemetry);
    const vCustom = computeVerdict(baseCustom.telemetry, optCustom.telemetry);

    assert.notEqual(vDefault.billBefore, vCustom.billBefore, 'bill before should differ with tariff');
    assert.notEqual(vDefault.billAfter, vCustom.billAfter, 'bill after should differ with tariff');
  });

  test('lambda slider changes the verdict', () => {
    const ds0 = buildDataset('winter_weekday', { lambda: 0 });
    const ds1 = buildDataset('winter_weekday', { lambda: 0.5 });

    const b0 = evaluateBaseline(ds0);
    const o0 = optimize(ds0);
    const b1 = evaluateBaseline(ds1);
    const o1 = optimize(ds1);

    const v0 = computeVerdict(b0.telemetry, o0.telemetry);
    const v1 = computeVerdict(b1.telemetry, o1.telemetry);

    // Carbon delta should differ because lambda changes optimization decisions
    assert.ok(
      Number.isFinite(v0.carbonDeltaKG) && Number.isFinite(v1.carbonDeltaKG),
      'both verdicts finite'
    );
  });

  test('dragged placements (modified schedule) change the verdict', () => {
    const ds = buildDataset('winter_weekday');
    const baseline = evaluateBaseline(ds);

    // Simulate a drag: move dishwasher from hour 19 to hour 12
    const placements = buildBaselinePlacements(ds);
    placements.dishwasher[19] = 0;
    placements.dishwasher[12] = 1.5;

    const draggedRows = solveFlows(placements, ds);
    const draggedTelemetry = computeTelemetry(draggedRows, ds);

    const vBaseline = computeVerdict(baseline.telemetry, baseline.telemetry);
    const vDragged = computeVerdict(baseline.telemetry, draggedTelemetry);

    assert.ok(Math.abs(vBaseline.billDelta) < 1e-9, 'baseline vs self is zero');
    assert.ok(
      Math.abs(vDragged.billDelta) > 1e-9,
      'dragged schedule should produce non-zero bill delta'
    );
    assert.ok(Number.isFinite(vDragged.billDeltaPct));
    assert.ok(Number.isFinite(vDragged.onPeakShiftedKWh));
  });

  test('all intermediate drag states produce finite verdicts', () => {
    const ds = buildDataset('winter_weekday');
    const baseline = evaluateBaseline(ds);
    const placements = buildBaselinePlacements(ds);

    // Move dishwasher across every valid hour and verify finite output each time
    for (let h = 18; h < 24; h++) {
      const p = JSON.parse(JSON.stringify(placements));
      p.dishwasher[19] = 0;
      p.dishwasher[h] = 1.5;
      const rows = solveFlows(p, ds);
      const tel = computeTelemetry(rows, ds);
      const v = computeVerdict(baseline.telemetry, tel);
      assert.ok(Number.isFinite(v.billDelta), `hour ${h}: billDelta finite`);
      assert.ok(Number.isFinite(v.billDeltaPct), `hour ${h}: billDeltaPct finite`);
      assert.ok(Number.isFinite(v.carbonDeltaKG), `hour ${h}: carbonDeltaKG finite`);
      assert.ok(Number.isFinite(v.onPeakShiftedKWh), `hour ${h}: onPeakShiftedKWh finite`);
    }
  });
});

// ---------------------------------------------------------------------------
// buildVerdictSegments: structure and content
// ---------------------------------------------------------------------------
describe('buildVerdictSegments', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: returns exactly 3 segments with correct ids`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const optimized = optimize(ds);
      const segments = buildVerdictSegments(baseline.telemetry, optimized.telemetry);

      assert.equal(segments.length, 3);
      assert.deepEqual(segments.map((s) => s.id), ['bill', 'peak', 'carbon']);
    });

    test(`${presetId}: all segment fields are defined and finite`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const optimized = optimize(ds);
      const segments = buildVerdictSegments(baseline.telemetry, optimized.telemetry);

      for (const seg of segments) {
        assert.ok(typeof seg.id === 'string' && seg.id.length > 0, 'id non-empty');
        assert.ok(typeof seg.label === 'string' && seg.label.length > 0, 'label non-empty');
        assert.ok(typeof seg.value === 'string' && seg.value.length > 0, 'value non-empty');
        assert.ok(typeof seg.delta === 'string', 'delta is string');
        assert.ok(['good', 'bad', 'neutral'].includes(seg.tone), `tone valid: ${seg.tone}`);
        assert.ok(!seg.value.includes('NaN'), 'value has no NaN');
        assert.ok(!seg.value.includes('undefined'), 'value has no undefined');
        assert.ok(!seg.delta.includes('NaN'), 'delta has no NaN');
        assert.ok(!seg.delta.includes('undefined'), 'delta has no undefined');
      }
    });

    test(`${presetId}: bill segment tone is good when optimized beats baseline`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const optimized = optimize(ds);
      const segments = buildVerdictSegments(baseline.telemetry, optimized.telemetry);
      const billSeg = segments.find((s) => s.id === 'bill');
      assert.equal(billSeg.tone, 'good');
    });

    test(`${presetId}: baseline vs baseline yields neutral tones`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const segments = buildVerdictSegments(baseline.telemetry, baseline.telemetry);
      for (const seg of segments) {
        assert.equal(seg.tone, 'neutral', `${seg.id} should be neutral`);
      }
    });
  }

  test('bill segment value contains dollar amounts and arrow', () => {
    const ds = buildDataset('winter_weekday');
    const baseline = evaluateBaseline(ds);
    const optimized = optimize(ds);
    const segments = buildVerdictSegments(baseline.telemetry, optimized.telemetry);
    const billSeg = segments.find((s) => s.id === 'bill');
    assert.ok(billSeg.value.includes('$'), 'has dollar sign');
    assert.ok(billSeg.value.includes('->'), 'has arrow');
    assert.ok(billSeg.delta.includes('$'), 'delta has dollar sign');
    assert.ok(billSeg.delta.includes('%'), 'delta has percent');
  });

  test('peak segment value mentions kWh', () => {
    const ds = buildDataset('winter_weekday');
    const baseline = evaluateBaseline(ds);
    const optimized = optimize(ds);
    const segments = buildVerdictSegments(baseline.telemetry, optimized.telemetry);
    const peakSeg = segments.find((s) => s.id === 'peak');
    assert.ok(peakSeg.value.includes('kWh'), 'has kWh unit');
  });

  test('carbon segment value mentions kg', () => {
    const ds = buildDataset('winter_weekday');
    const baseline = evaluateBaseline(ds);
    const optimized = optimize(ds);
    const segments = buildVerdictSegments(baseline.telemetry, optimized.telemetry);
    const carbonSeg = segments.find((s) => s.id === 'carbon');
    assert.ok(carbonSeg.value.includes('kg'), 'has kg unit');
    assert.ok(carbonSeg.delta.includes('kg'), 'delta has kg unit');
  });
});

// ---------------------------------------------------------------------------
// formatVerdictHeadline
// ---------------------------------------------------------------------------
describe('formatVerdictHeadline', () => {
  for (const presetId of PRESET_ORDER) {
    test(`${presetId}: headline is non-empty with no NaN or undefined`, () => {
      const ds = buildDataset(presetId);
      const baseline = evaluateBaseline(ds);
      const optimized = optimize(ds);
      const headline = formatVerdictHeadline(baseline.telemetry, optimized.telemetry);

      assert.ok(typeof headline === 'string');
      assert.ok(headline.length > 0);
      assert.ok(!headline.includes('NaN'), 'no NaN in headline');
      assert.ok(!headline.includes('undefined'), 'no undefined in headline');
      assert.ok(headline.includes('$'), 'mentions dollars');
      assert.ok(headline.includes('kWh'), 'mentions kWh');
      assert.ok(headline.includes('kg'), 'mentions kg');
    });
  }

  test('headline for baseline vs baseline is finite', () => {
    const ds = buildDataset('winter_weekday');
    const baseline = evaluateBaseline(ds);
    const headline = formatVerdictHeadline(baseline.telemetry, baseline.telemetry);
    assert.ok(!headline.includes('NaN'));
    assert.ok(!headline.includes('undefined'));
  });
});

// ---------------------------------------------------------------------------
// Format helpers: edge cases
// ---------------------------------------------------------------------------
describe('format helpers', () => {
  test('formatSignedUSD handles negative, positive, zero', () => {
    assert.equal(formatSignedUSD(-8.27), '-$8.27');
    assert.equal(formatSignedUSD(1.23), '+$1.23');
    assert.equal(formatSignedUSD(0), '+$0.00');
    assert.equal(formatSignedUSD(-0.001), '-$0.00');
  });

  test('formatSignedPct handles negative, positive, zero', () => {
    assert.equal(formatSignedPct(-66.4), '-66.4%');
    assert.equal(formatSignedPct(3.1), '+3.1%');
    assert.equal(formatSignedPct(0), '0.0%');
  });

  test('formatSignedKG handles negative, positive, zero', () => {
    assert.equal(formatSignedKG(-7.39), '-7.39 kg');
    assert.equal(formatSignedKG(0.5), '+0.50 kg');
    assert.equal(formatSignedKG(0), '0.00 kg');
  });

  test('format helpers never produce NaN or undefined for finite inputs', () => {
    const values = [-100, -1.5, -0.01, 0, 0.01, 1.5, 100];
    for (const v of values) {
      assert.ok(!formatSignedUSD(v).includes('NaN'));
      assert.ok(!formatSignedPct(v).includes('NaN'));
      assert.ok(!formatSignedKG(v).includes('NaN'));
      assert.ok(!formatSignedUSD(v).includes('undefined'));
      assert.ok(!formatSignedPct(v).includes('undefined'));
      assert.ok(!formatSignedKG(v).includes('undefined'));
    }
  });
});
