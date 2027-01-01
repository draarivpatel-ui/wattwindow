# WattWindow

Your car and water heater could wait until night. See what that saves, hour by hour.

Live at: https://aariv.xyz/wattwindow/

Repo: https://github.com/draarivpatel-ui/wattwindow

Demo video: https://youtu.be/h-0QCD1GsZM

Track: AI for Planet

Your car and your water heater could both wait until the middle of the night. What would that save?

Try it. Open https://aariv.xyz/wattwindow/ and press Optimize My Day. On the sample winter weekday the same home, with the same solar panels and battery, goes from $12.46 to $4.19 for the day. No job gets less power. The car and the water heater move to after midnight, the dishwasher waits until 9 PM, and the battery carries the evening. Then drag one hour of car charging back to 6 PM and watch the bill climb.

The home, the prices and the weather are made up samples, so this is not a saving measured in a real house.

## The problem

Households on time-of-use electricity rates pay more when they run flexible loads (EV charging, dishwashers, laundry, pool pumps, water heaters) during the 4 PM to 9 PM peak window, when electricity in the sample rates costs 4x the night price and grid carbon intensity spikes as peaker plants come online. Few people see those prices hour by hour, so nothing tells them which jobs could simply wait.

## Quick start

No build step. No npm install. Requires any static HTTP server (browsers block ES module imports and service workers over `file://`).

```
# Serve statically (any static server works)
python3 -m http.server 8000
# then visit http://localhost:8000
```

Deploy to GitHub Pages: push this repo, enable Pages on the `main` branch, done. The `.nojekyll` file ensures ES modules load correctly.

## Features

- **Interactive 24h tariff + solar + carbon chart** with peak-zone shading, hover inspection, and editable price sliders
- **Drag-and-drop schedule grid**: move appliance blocks across 24 hours with live constraint validation; fully keyboard-operable (Arrow keys, Home/End) with screen-reader announcements
- **Deterministic whole-home optimizer**: greedy block placement + 500 improvement passes, runs in under 50 ms
- **Battery simulation**: 10 kWh capacity, 5 kW charge/discharge, 90% round-trip efficiency, SoC tracked hourly with trajectory validation
- **On-device ML forecaster**: Ridge Regression trained in-browser on 60 days of seeded synthetic telemetry (42 train / 18 held-out test days), with honest recursive 24-hour rollout R^2, MAE, RMSE metrics vs a persistence baseline
- **Oracle vs ML toggle**: schedule on perfect foresight or on the ML forecast; the ML-planned schedule is evaluated against realized actuals and the honest "Value of Perfect Foresight" gap is shown
- **4 scenario presets**: Winter Peak Weekday, Summer Heatwave Peak, EV Road-Trip Night (56 kWh), Cloudy Low-Solar Day
- **Live verdict strip**: compact engine-computed takeaway at the top of the page showing daily bill before/after with percent drop, on-peak kWh shifted, and daily CO2 impact; updates reactively on preset switch, drag, slider move, optimize, and reset
- **Before/after telemetry cards**: bill, carbon, peak import, on-peak kWh shifted, solar self-consumption, each with delta and percent change
- **Storage & Shifting Attribution Comparator**: runs the deterministic optimizer live across 3 storage configurations (0 kWh smart shifting only, 10 kWh current battery, 20 kWh double storage) on the active scenario and tariff. Renders an inline SVG comparison chart and 3 attribution cards that separate "Smart Appliance Shifting Savings" from "Additional Home Battery Savings" and "Double Storage Additional Savings". Every number is computed directly by the engine. Monotonicity guaranteed: 20 kWh <= 10 kWh <= 0 kWh <= baseline across all presets. Included in the printable shift card and JSON export.
- **Bill vs Carbon Pareto Frontier Explorer**: sweeps the carbon weight (lambda, $/kg CO2) across 5 settings chosen to span the schedule crossover thresholds found by a fine engine sweep (0.00 Bill-First, 0.25 Cost-Leaning, 0.60 Balanced, 0.70 Carbon-Leaning, 2.50 Carbon-First), running the deterministic optimizer live at each setting on the active scenario, tariff sliders, battery capacity, and schedule source. Renders a pure-DOM SVG scatter/curve chart plotting Daily Bill ($) vs Daily Carbon (kg CO2) with the active operating point highlighted, 5 clickable >=44x44px preset buttons that instantly set the carbon weight slider and re-optimize, and a summary table with exact daily bill, daily carbon, bill savings vs baseline, carbon reduction vs baseline, and the marginal abatement cost ($/tonne CO2 avoided when moving from Bill-First to each lower-carbon point). Co-benefit points (carbon drops with zero extra bill cost) are honestly labeled "Co-benefit (saves money & carbon)" with $0/t. Points whose schedule is byte-identical to an earlier weight are honestly labeled with the duplicate weight and render with reduced opacity, because the optimizer genuinely has only a few distinct schedule outcomes per preset across the whole lambda range. Included in the printable shift card and JSON export.
- **Winter Peak-Demand & Grid-Event Resilience Simulator**: stress-tests the optimized schedule against 4 deterministic 4-hour winter grid-emergency scenarios (Peak Demand Alert 17:00-21:00, Extreme Cold Snap 06:00-10:00, Transformer Brownout Cap 18:00-22:00 with a hard 3.0 kW import ceiling, Winter Evening Ramp 16:00-20:00). Compares Baseline Unshifted Load, WattWindow Shifted Load, and Shifted + Battery Reserve on exact kW peak clipping, grid-stress kWh shed, bill surge avoided ($), and CO2 avoided (kg). All three strategies plan on the base tariff (the event is a surprise); only the reserve strategy's battery knows the event window and holds capacity for it. Renders a pure-DOM SVG line chart with the event window shaded, 4 clickable >=44x44px scenario buttons, and a comparison table with exact metrics and deltas. Includes honest disclosure that modeled grid events are deterministic planning scenarios, not predictions. A compact 1-line resilience summary is included on the printable shift card.
- **Grid Shock and Outage Comparator** (new in v11): re-runs the real optimizer on the active day for 3 grid shocks, side by side with the normal day: Grid Flex Alert (16:00-20:00 price doubled), Heavy Cloud Cover (solar down 60%), and Evening Grid Outage (17:00-21:00 blackout with the home islanded on its battery). Each card shows naive vs re-planned bill, savings protected, peak grid energy and power shaved, and carbon change. The outage card shows how long the critical load stays on and when the battery runs empty. A 24-hour chart shows what the plan moves, and one click previews the shock schedule without changing your plan. See the section below for the assumptions.
- **Forecast Uncertainty & Error-Budget Sensitivity Panel**: answers "How robust is the ML-planned schedule when the forecast is wrong?" Applies deterministic +/-10% / +/-20% perturbations to the on-device Ridge forecaster's solar and carbon predictions across 5 error levels (-20%, -10%, Base, +10%, +20%). At each level the deterministic optimizer re-plans on the perturbed forecast, then the plan is evaluated on the same realized actuals. The sweep is evaluated at the user's carbon weight when forecast error actually changes schedule decisions there; at the default bill-only weight (lambda = 0), where forecast error cannot move any placement decision, it is evaluated at a disclosed balanced carbon weight (0.55 or 0.70 $/kg, verified non-flat on all 4 presets) and the panel, CSV export, JSON report, and print card all state the exact evaluated weight. In v10.1, when the reference base forecast level itself leaves an appliance unscheduled, an explicit note surfaces in the panel and print line so deltas vs base are transparently interpreted against a degraded reference. Renders a pure-DOM SVG dual-axis line chart plotting daily bill ($) and daily carbon (kg CO2) across the error spectrum with the base forecast highlighted, 5 clickable >=44x44px error-level buttons, and a summary table with exact bill, carbon, peak import, constraint violation counts, and deltas vs the base forecast. Includes OWASP-safe CSV export with formula-injection neutralization (cells starting with =, +, -, @ are single-quote prefixed) and a 1-line sensitivity summary on the printable shift card. Every number is computed live by the engine.
- **CSV + JSON export**: 19-column schedule CSV, 6-row summary CSV, full JSON report with a comparison section (on-peak kWh shifted, bill and carbon savings) plus the full storage attribution breakdown
- **Zero-backend shareable plan link**: "Copy Plan Link" button encodes the active preset, tariff sliders, carbon weight, and schedule source into a compact validated `#home=...` URL hash. Strict key whitelist, range clamping, zero prototype pollution, graceful silent dismissal of malformed hashes. Recipients open the link and see the exact same plan.
- **Printable refrigerator shift card**: "Print Shift Card" button renders an ink-friendly 1-page card via `@media print` showing tonight's optimized run window for each appliance, exact avoided kg CO2 and bill savings vs naive evening timing, and the grid peak hours to skip. All values rendered via pure `textContent` (zero XSS). In v10.1 the 1-page claim is enforced by CSS (`@page size: auto`, `break-inside: avoid` on every section, tightened metrics, forced white paper in dark theme) and verified by `scripts/print-verify.mjs`: Chromium CDP print-to-PDF confirms `pdfinfo` reports `Pages: 1` for both US Letter and A4 across all 4 presets in both themes.
- **FNV-1a reproducibility hash**: same input always produces the same schedule hash, shown in the footer
- **6-step interactive product tour** with a reset button for reproducible live runs
- **Light/dark theme**, WCAG AA contrast, `prefers-reduced-motion` support, zero external URLs
- **Offline-first PWA**: service worker caches all assets for offline use after first visit (requires HTTP(S); service workers are unavailable on `file://`)

## Architecture

```
index.html              Single page, semantic HTML, zero external references
styles.css              Hand-rolled CSS, light + dark themes, no CDN fonts, @media print shift card
manifest.webmanifest    PWA manifest
sw.js                   Scoped service worker (wattwindow-v20-static cache prefix only)
share.js                Zero-backend shareable plan link (#home= hash encode/decode + Copy button)
print-card.js           Printable refrigerator shift card (pure model + @media print rendering)
.nojekyll               0-byte file for GitHub Pages ES module support
src/
  app.js                UI wiring: charts, grid, drag-drop, keyboard, tour, exports
  engine/
    presets.js          4 scenario presets, seeded PRNG (mulberry32), constants, weather forecasts
    constraints.js      Schedule validation: balance, SoC trajectory, windows, arbitrage
    optimizer.js        Deterministic scheduler + baseline + telemetry + forecast-vs-oracle eval
    ml-forecast.js      Ridge Regression (Gaussian elimination), synthetic data, recursive eval
    export.js           CSV generation, FNV-1a hash, JSON report
    verdict.js          Pure live-verdict formatter (bill, peak shift, CO2 takeaway)
    attribution.js      3-tier storage attribution comparator (shifting vs battery)
    pareto.js           5-weight crossover-spanning Bill vs Carbon Pareto frontier sweep with marginal abatement cost
    resilience.js       4-scenario grid-event resilience simulator (3-strategy comparison)
    sensitivity.js      5-level forecast uncertainty sensitivity sweep with disclosed evaluated weight and OWASP-safe CSV export
    shocks.js           Grid shock comparator: re-plans the active day for 3 grid shocks, with blackout battery islanding
tests/
  engine.test.mjs       Presets, constraints, energy balance, battery, EV, windows, SoC trajectory
  determinism-ml.test.mjs  Hash, CSV format, Ridge Regression, recursive ML metrics, zero-leakage
  verdict.test.mjs      Verdict formatter: all presets, slider/drag states, zero NaN/undefined
  contrast.test.mjs     WCAG contrast ratios: all text pairs >= 4.5:1, border pairs >= 3.0:1, both themes
  sw.test.mjs           Service worker contract: scoped v20 cache, ignoreSearch, synchronous waitUntil; skip-link and radio input 44px touch targets
  share-print.test.mjs  Plan hash round-trip, hostile hash rejection, print card accuracy, zero src/ diff
  attribution.test.mjs  3-tier storage attribution: monotonicity, exact breakdown, annualized projections, SW v20 contract, core engine zero-diff
  pareto.test.mjs       5-weight Pareto frontier: optimizer parity, marginal abatement cost math, co-benefit edge cases, SW v20 contract, core engine zero-diff
  resilience.test.mjs   4-scenario grid-event resilience: 3-strategy comparison, reserve solver battery behavior, grid cap enforcement, delta math, determinism, negative-delta display formatting (R2 regression), delta color specificity (R3 regression), unserved cell color specificity + WCAG AA contrast (R4 regression), SW v20 contract, UI hygiene, core engine zero-diff
  sensitivity.test.mjs  5-level forecast uncertainty sensitivity: perturbed-forecast planning, actuals evaluation, delta math, determinism, OWASP CSV neutralization, disclosed balanced-weight evaluation, SW v20 contract, UI hygiene, core engine zero-diff
  shocks.test.mjs       Grid shocks: film-number parity, monotonicity, hourly blackout energy balance, survival bounds, non-mutation, published-table accuracy
  copy-accuracy.test.mjs  Submitted-copy numerical accuracy: README/DEVPOST shifting-share figures recomputed live from the engine (P0-1 regression)
  preset-freshness.test.mjs  Preset-switch state freshness: selectPreset clears placements, 0 phantom violations (P1-1 regression)
  placements-consistency.test.mjs  optimize() placements/rows consistency (P1-1 regression) and sensitivity violations shape (P2 regression)
scripts/
  check.mjs             Static checks: syntax, URLs, Math.random, dashes, paths
  print-verify.mjs      Chromium CDP print-to-PDF verification (1-page Letter+A4, all presets/themes)
  print-verify-driver.py  Playwright driver for print-verify.mjs
```

Zero runtime dependencies. `package.json` exists only for `npm test` and `npm run check`.

## The optimizer

**Objective** (per hour h in 0..23), with user-visible carbon weight lambda:

```
minimize  sum(import_h * price_h) - sum(export_h * feedIn_h) + lambda * sum(import_h * carbon_h)
```

**Constraints**:

- Energy balance: `solar_h + discharge_h + import_h = totalLoad_h + charge_h + export_h` (tolerance 1e-6)
- Battery SoC within [0%, 100%] every hour; never simultaneous charge and discharge
- SoC trajectory consistency: `soc_h = soc_{h-1} + charge_h * etaC - discharge_h / etaD` (tolerance 1e-3 kWh)
- Charge/discharge capped at 5 kW; 90% round-trip efficiency (eta_c = eta_d = sqrt(0.9))
- No grid arbitrage: export only from excess solar or battery discharge, never from grid import
- Non-splittable blocks fully inside allowed windows; EV cumulative energy by 07:00 meets target
- All windows use half-open `[start, end)` semantics (EV window `[17, 31)` = hours 17..23 and 0..6)

**Algorithm**:

1. Place non-splittable blocks greedily at the feasible start with lowest average effective price
2. Allocate splittable EV charging hour-by-hour in ascending price order within the 17:00-07:00 window
3. Solve battery flows: charge from excess solar, discharge into highest-price hours
4. Run 500 deterministic single-block-move improvement passes; accept only strict improvements
5. Emit schedule, telemetry, and FNV-1a hash over the canonical CSV

**Flexible appliances**:

| Appliance | Power | Duration | Window | Splittable |
|---|---|---|---|---|
| EV | 7.2 kW max | 40 kWh by 07:00 | 17:00-07:00 | Yes |
| Dishwasher | 1.5 kW | 1 h | 18:00-24:00 | No |
| Laundry | 1.0 kW | 2 h | 08:00-20:00 | No |
| Pool pump | 1.0 kW | 6 h | 09:00-17:00 | No |
| Water heater | 4.0 kW | 3 h | 00:00-06:00 or 10:00-15:00 | No |
| Base load | 0.4 kW | always | always | n/a |

**Baseline** (the unoptimized schedule the optimizer beats): EV starts 18:00, dishwasher 19:00, laundry 17:00, water heater 17:00 (intentional peak-window violation for demonstration), pool pump 11:00.

## The ML forecaster

A genuine Ridge Regression model trained entirely in the browser:

- **Solver**: closed-form normal equations `(X^T X + alpha I)^-1 X^T y` via Gaussian elimination with partial pivoting
- **Features** (21 per hour): 4 Fourier harmonics of hour-of-day, cloud cover, normalized temperature, clear-sky elevation proxy, weekend flag, lagged irradiance, nonlinear cloud transmittance x elevation interaction, temperature derating factor, 5 time-of-day bucket indicators, 1 cloud x peak interaction
- **Training data**: 60 days of seeded synthetic weather/irradiance/grid-carbon telemetry (mulberry32 PRNG, fixed seed) with realistic nonlinearities: cloud transmittance `(1 - 0.75 * cloud^1.35)`, temperature panel derating, stochastic passing clouds, non-linear duck-curve peaker ramps, and forecast-vs-actual cloud uncertainty. Split chronologically into 42 train days and 18 held-out test days.
- **Targets**: next-24h hourly solar kW and grid carbon intensity (shown in the UI as g CO2/kWh; the model trains in kg CO2/kWh and display values are kg x 1000)
- **Zero leakage**: the forecast context builder (`buildPresetForecastContext`) reads only `preset.weatherForecast` (day-ahead NWP-style data), never `preset.solar` or `preset.carbon`. Unit tests verify this by passing presets with `solar: null, carbon: null`.
- **Recursive evaluation**: held-out metrics are computed via recursive 24-hour rollout (`forecastNext24h`), the exact same regime used at runtime. Lagged irradiance at hour h comes only from the model's own prediction at h-1, never from actuals.
- **Honest metrics**: recursive held-out MAE, RMSE, R^2 for both models, plus comparison against a persistence baseline (which also has zero leakage on element 0).

The training data is **synthetic educational telemetry**, clearly labeled as such in the UI. It exists to demonstrate that on-device ML inference works offline with zero network calls. It is not real grid data.

### Recursive held-out ML metrics (18 test days, seed 12025, alpha 0.5)

| Model | R^2 | MAE | RMSE | Persistence R^2 | Persistence MAE | Persistence RMSE |
|---|---|---|---|---|---|---|
| Solar (kW) | 0.9789 | 0.1213 | 0.2178 | 0.8640 | 0.3516 | 0.5535 |
| Carbon (gCO2/kWh) | 0.9077 | 19.2 | 23.9 | 0.5302 | 38.4 | 54.0 |

Both models strictly beat persistence on R^2, MAE, and RMSE.

## Forecast-vs-Oracle evaluation

When schedule source is set to ML Forecast, the app:

1. Builds a forecast dataset (solar/carbon replaced by ML predictions) for **planning only**
2. Runs the optimizer on the forecast dataset to get planned placements
3. Evaluates those placements against the **actual** dataset via `solveFlows`
4. Compares against the oracle (perfect-foresight) plan, also evaluated on actuals

The "Value of Perfect Foresight" panel shows the honest gap: both schedules are evaluated on the same realized actuals, so the gap is never negative due to comparing on different data.

## Verified per-preset results

All numbers below are measured by running the engine at commit time. Baseline is the unoptimized schedule; Optimized is the deterministic oracle plan. ML-vs-Oracle gap is the ML-planned schedule evaluated on actuals minus the oracle plan evaluated on actuals.

| Preset | Baseline Bill | Optimized Bill | Baseline CO2 | Optimized CO2 | On-Peak kWh Shifted | Baseline Peak kW | Optimized Peak kW | ML-vs-Oracle Gap | Hash |
|---|---|---|---|---|---|---|---|---|---|
| Winter Peak Weekday | $12.46 | $4.19 | 25.40 kg | 18.01 kg | 29.91 kWh | 13.10 | 0.00 | +$0.02 | `06a3c474` |
| Summer Heatwave Peak | $12.40 | $2.94 | 22.60 kg | 12.76 kg | 28.11 kWh | 13.10 | 0.00 | +$0.00 | `3752e126` |
| EV Road-Trip Night | $14.03 | $5.98 | 31.76 kg | 24.19 kg | 30.01 kWh | 13.10 | 0.00 | +$0.10 | `3c5f75be` |
| Cloudy Low-Solar Day | $14.21 | $5.32 | 32.08 kg | 23.31 kg | 34.98 kWh | 13.10 | 0.00 | +$0.00 | `e2656c33` |

ML-planned schedules have zero constraint violations and strictly beat baseline on bill across all 4 presets. The ML-vs-Oracle gap is non-negative on all presets (near-zero on Summer Heatwave and Cloudy Low-Solar where the forecast happens to produce nearly the same optimal placement).

## Telemetry definitions

- `bill_usd` = sum(import_h * price_h) - sum(export_h * feedIn_h)
- `carbon_kg` = sum(import_h * carbon_h) - sum(export_h * carbon_h) (exports credited at same-hour intensity)
- `peak_import_kw` = max grid import during 16:00-21:00
- `solar_self_consumption_pct` = on-site solar use / total solar generation
- `on_peak_import_kwh` = total grid import during 16:00-21:00
- `on_peak_kwh_shifted` = max(0, baseline on_peak_import_kwh - optimized on_peak_import_kwh), the headline kWh moved off peak

Grid carbon intensity is shown in the UI, CSV, and charts in standard gCO2/kWh (kg x 1000, e.g. 250-620 gCO2/kWh). Total daily carbon savings remain in kg CO2. Carbon intensity values are illustrative, not measured grid data.

## CSV export formats

`wattwindow_schedule.csv` (19 columns, 24 rows + header). Grid carbon intensity is in gCO2/kWh:

```
hour,price_usd_per_kwh,feed_in_usd_per_kwh,solar_kw,grid_import_kw,grid_export_kw,battery_charge_kw,battery_discharge_kw,battery_soc_pct,ev_kw,dishwasher_kw,laundry_kw,pool_pump_kw,water_heater_kw,base_load_kw,total_load_kw,grid_carbon_g_per_kwh,hour_cost_usd,hour_carbon_kg
```

`wattwindow_summary.csv` (6 metric rows + header):

```
metric,baseline,optimized,delta,delta_pct
bill_usd,...
carbon_kg,...
peak_import_kw,...
solar_self_consumption_pct,...
on_peak_import_kwh,...
on_peak_kwh_shifted,...
```

## Reproducibility

Every schedule produces an FNV-1a 32-bit hash over the canonical CSV string. The same dataset + lambda + schedule source always produces the same hash, displayed in the UI footer and embedded in the JSON report. There is zero `Math.random()` anywhere in the codebase; all synthetic data uses a seeded mulberry32 PRNG.

## Storage & Shifting Attribution

The attribution comparator answers the #1 homeowner question: "How much of my savings comes from smart shifting with no battery vs adding a home battery?" It runs the existing deterministic optimizer across 3 storage configurations on the active scenario and tariff:

| Storage | Configuration | What it isolates |
|---|---|---|
| No Battery | 0 kWh / 0 kW | Smart appliance shifting only |
| Current Battery | 10 kWh / 5 kW | Shifting + current home battery |
| Double Storage | 20 kWh / 5 kW | Shifting + doubled battery capacity |

Each tier reports the **best achievable** bill and carbon across all tiers with capacity <= its own. This is physically honest (a 20 kWh battery can always be operated within a 10 kWh envelope) and guarantees monotonicity: 20 kWh <= 10 kWh <= 0 kWh <= baseline, for both bill and carbon, across all 4 presets and all lambda values.

### Verified attribution results (lambda = 0)

| Preset | Baseline | 0 kWh (Shift Only) | 10 kWh (Current) | 20 kWh (Double) | Shift Savings | Battery Added | Double Added |
|---|---|---|---|---|---|---|---|
| Winter Peak Weekday | $12.46 | $5.30 | $4.19 | $4.19 | $7.15/day | $1.12/day | $0.00/day |
| Summer Heatwave Peak | $12.40 | $3.52 | $2.94 | $2.94 | $8.88/day | $0.58/day | $0.00/day |
| EV Road-Trip Night | $14.03 | $7.47 | $5.98 | $5.16 | $6.56/day | $1.49/day | $0.82/day |
| Cloudy Low-Solar Day | $14.21 | $6.45 | $5.32 | $4.61 | $7.76/day | $1.13/day | $0.71/day |

Note: `0 kWh (Shift Only)` and `Shift Savings` (e.g., `$7.15/day` on Winter Peak Weekday) compare shifting with no battery (`0 kWh`) against the unshifted baseline home that has the `10 kWh` battery (`Baseline` column), rather than against a no-battery baseline.

**Winter Peak Weekday detail** (the default preset):

| Metric | Baseline | 0 kWh | 10 kWh | 20 kWh |
|---|---|---|---|---|
| Daily bill | $12.46 | $5.30 | $4.19 | $4.19 |
| Daily CO2 | 25.40 kg | 20.02 kg | 18.01 kg | 18.01 kg |
| Peak import (16-21) | 13.10 kW | 0.70 kW | 0.00 kW | 0.00 kW |

Attribution breakdown for Winter Peak Weekday:

| Component | Bill savings | CO2 savings | Annualized bill | Annualized CO2 |
|---|---|---|---|---|
| Smart Appliance Shifting | $7.15/day | 5.38 kg/day | $2,611/yr | 1,964 kg/yr |
| Additional Home Battery (10 kWh) | $1.12/day | 2.01 kg/day | $407/yr | 735 kg/yr |
| Double Storage (20 kWh) | $0.00/day | 0.00 kg/day | $0/yr | 0 kg/yr |

On Winter Peak Weekday and Summer Heatwave Peak, doubling storage from 10 kWh to 20 kWh adds $0/day: the greedy optimizer already captures all available arbitrage with 10 kWh on those tariffs. On EV Road-Trip Night and Cloudy Low-Solar Day, the extra capacity adds $0.82/day and $0.71/day respectively. Comparing shifting with no battery (0 kWh) against a home that has the 10 kWh battery but does not shift (baseline), shifting delivers 81.5-93.9% of total savings depending on preset (engine-verified: 86.5% Winter, 93.9% Summer, 81.5% EV Road-Trip, 87.3% Cloudy), which is the key insight for homeowners deciding whether a battery purchase is worth it.

## Bill vs Carbon Pareto Frontier

The Pareto frontier explorer answers the climate-economics question: "What does each tonne of CO2 avoided actually cost?" It runs the deterministic optimizer live across 5 carbon-weight (lambda) settings on the active scenario, tariff sliders, battery capacity, and schedule source:

| Carbon Weight | Label | What it optimizes |
|---|---|---|
| 0.00 $/kg | Bill-First | Pure cost minimization, carbon ignored |
| 0.25 $/kg | Cost-Leaning | Mostly cost, slight carbon preference |
| 0.60 $/kg | Balanced | Carbon competitive with price at the Winter/Summer window crossover |
| 0.70 $/kg | Carbon-Leaning | Past the Winter midday-window crossover |
| 2.50 $/kg | Carbon-First | Deep carbon territory, past the Cloudy crossover |

The five weights span the schedule crossover thresholds found by a fine engine sweep (lambda 0 to 20 $/kg in 0.05 steps) across all 4 presets, so distinct Pareto-optimal schedules appear across the frontier on every preset (3 distinct bill/carbon outcomes per preset, the maximum the deterministic optimizer produces over the entire lambda range). Weights whose schedules are byte-identical to an earlier weight are labeled with the duplicate and render with reduced opacity and a dashed stroke.

Each point reports exact daily bill ($), daily carbon (kg CO2), bill savings vs baseline, carbon reduction vs baseline, and the **marginal abatement cost** ($/tonne CO2 avoided when moving from Bill-First to that point). The MAC is computed as `(bill_point - bill_billFirst) / (carbon_billFirst - carbon_point) * 1000`. When carbon drops with zero or negative extra bill cost, the point is honestly labeled a **co-benefit** ("Co-benefit (saves money & carbon)") with MAC = $0/t. When carbon does not drop, MAC is null and the label says so.

The explorer renders a pure-DOM SVG scatter/curve chart (zero `innerHTML`, pure `createElementNS`/`textContent`) plotting Daily Bill ($) on the X axis vs Daily Carbon (kg CO2) on the Y axis, with the baseline shown as a hollow red diamond and the active operating point highlighted. Five clickable >=44x44px preset buttons let the user jump the carbon weight slider to any sweep point and re-optimize instantly. All SVG labels and buttons use theme-safe CSS custom properties verified at WCAG AA contrast (>= 4.5:1) in both light and dark themes.

## Winter Peak-Demand & Grid-Event Resilience Simulator

The resilience simulator answers the grid-stress question: "What happens to my home during a 4-hour winter grid emergency?" It compares three strategies across 4 deterministic planning scenarios:

| Scenario | Window | Surge Price | Surge Carbon | Grid Cap |
|---|---|---|---|---|
| Peak Demand Alert | 17:00-21:00 | $0.55/kWh | 0.75 kg/kWh | none |
| Extreme Cold Snap | 06:00-10:00 | $0.48/kWh | 0.68 kg/kWh | none |
| Transformer Brownout Cap | 18:00-22:00 | $0.62/kWh | 0.82 kg/kWh | 3.0 kW |
| Winter Evening Ramp | 16:00-20:00 | $0.50/kWh | 0.70 kg/kWh | none |

| Strategy | What it represents |
|---|---|
| Baseline Unshifted Load | Naive evening appliance timing, greedy battery on normal prices |
| WattWindow Shifted Load | Deterministic optimizer on the base tariff, greedy battery |
| Shifted + Battery Reserve | Same optimized placements, battery pre-positioned for the event |

All three strategies plan on the **base dataset** (normal time-of-use tariff). The grid event is a surprise during evaluation: surge pricing, surge carbon intensity, and (for the brownout scenario) a hard import cap are applied to the event-window hours when computing metrics. Only the reserve strategy's battery knows the event window in advance; it holds capacity during non-event hours and discharges at maximum rate during the event.

Each strategy reports exact **peak import kW**, **event import kWh**, **event cost at surge prices ($)**, **event carbon at surge intensity (kg CO2)**, and **unserved load kWh** (for capped scenarios). Deltas vs baseline show peak kW clipped, grid-stress kWh shed, bill surge avoided, and CO2 avoided. Delta cells use sign-aware formatting (R2): reductions display as `-X.XX` with a green `.resilience-delta-good` class, increases as `+X.XX` with an amber `.resilience-delta-warn` class, and near-zero as `0.00` with a neutral `.resilience-delta-neutral` class, all at WCAG AA contrast in both themes.

The simulator renders a pure-DOM SVG line chart (zero `innerHTML`, pure `createElementNS`/`textContent`) plotting grid import kW across 24 hours for all three strategies, with the event window shaded and the grid cap (when set) shown as a dashed red line. Four clickable >=44x44px scenario buttons switch between events instantly. All SVG labels use theme-safe CSS custom properties verified at WCAG AA contrast in both light and dark themes.

**Honest disclosure**: modeled grid events are deterministic planning scenarios, not predictions. Surge pricing and carbon intensity are illustrative emergency values. Actual utility events vary. The simulator also honestly shows edge cases where bill-optimized scheduling can increase grid stress during unexpected events (for example, the EV road-trip preset schedules charging at hour 6, the cheapest rate, which falls inside the cold snap event window).

## Grid Shock and Outage Comparator

This panel answers "what happens to my bill and my battery when the grid has a bad day, and what should I change?" It uses whatever day is active: preset, price sliders and carbon weight. The optimizer re-plans the day for each event.

It differs from the resilience simulator above. There the event is a surprise and the schedule stays put. Here you hear about the event before the day starts, so the plan can change.

| Event | What changes |
|---|---|
| Normal Day | Nothing |
| Grid Flex Alert | Import price doubles from 16:00 to 20:00 |
| Heavy Cloud Cover | Every solar hour drops by 60% |
| Evening Grid Outage | Grid import and export are zero from 17:00 to 21:00 |

Results at the default prices and carbon weight. "Naive" is the unshifted evening routine under the same event. The shaved column covers 16:00 to 21:00. A test recomputes both tables from the engine.

| Preset | Event | Naive bill | Re-planned bill | Savings protected | Evening grid draw shaved | Carbon vs naive |
|---|---|---|---|---|---|---|
| Winter Peak Weekday | Normal Day | $12.46 | $4.19 | $8.27 | 29.91 kWh / 13.10 kW | -7.39 kg |
| Winter Peak Weekday | Grid Flex Alert | $19.60 | $4.19 | $15.41 | 29.91 kWh / 13.10 kW | -7.39 kg |
| Winter Peak Weekday | Heavy Cloud Cover | $14.35 | $5.00 | $9.35 | 34.57 kWh / 13.10 kW | -8.72 kg |
| Winter Peak Weekday | Evening Grid Outage | $5.96 | $4.26 | $1.71 | 29.91 kWh cut off, now 0.00 | -1.91 kg |
| Summer Heatwave Peak | Normal Day | $12.40 | $2.94 | $9.46 | 28.11 kWh / 13.10 kW | -9.85 kg |
| Summer Heatwave Peak | Grid Flex Alert | $20.19 | $2.94 | $17.25 | 28.11 kWh / 13.10 kW | -9.85 kg |
| Summer Heatwave Peak | Heavy Cloud Cover | $14.31 | $3.81 | $10.50 | 30.85 kWh / 13.10 kW | -10.93 kg |
| Summer Heatwave Peak | Evening Grid Outage | $4.21 | $3.07 | $1.15 | 28.11 kWh cut off, now 0.00 | -1.18 kg |
| EV Road-Trip Night | Normal Day | $14.03 | $5.98 | $8.05 | 30.01 kWh / 13.10 kW | -7.57 kg |
| EV Road-Trip Night | Grid Flex Alert | $21.20 | $5.98 | $15.22 | 30.01 kWh / 13.10 kW | -7.57 kg |
| EV Road-Trip Night | Heavy Cloud Cover | $15.94 | $7.14 | $8.81 | 34.76 kWh / 13.10 kW | -8.16 kg |
| EV Road-Trip Night | Evening Grid Outage | $7.32 | $6.08 | $1.24 | 30.01 kWh cut off, now 0.00 | -1.82 kg |
| Cloudy Low-Solar Day | Normal Day | $14.21 | $5.32 | $8.89 | 34.98 kWh / 13.10 kW | -8.77 kg |
| Cloudy Low-Solar Day | Grid Flex Alert | $22.42 | $5.32 | $17.10 | 34.98 kWh / 13.10 kW | -8.77 kg |
| Cloudy Low-Solar Day | Heavy Cloud Cover | $14.75 | $5.82 | $8.93 | 35.28 kWh / 13.10 kW | -8.82 kg |
| Cloudy Low-Solar Day | Evening Grid Outage | $7.48 | $5.32 | $2.16 | 34.98 kWh cut off, now 0.00 | -2.81 kg |

| Preset | Critical load on, naive | Critical load on, re-planned (of 4 h) | Re-planned battery at 17:00 | Re-planned battery at 21:00 |
|---|---|---|---|---|
| Winter Peak Weekday | 1 h 45 min, empty at 18:45 | 4 h | 8.21 kWh | 6.52 kWh |
| Summer Heatwave Peak | 2 h, empty at 19:00 | 4 h | 9.68 kWh | 8.95 kWh |
| EV Road-Trip Night | 1 h 44 min, empty at 18:44 | 4 h | 4.16 kWh | 2.47 kWh |
| Cloudy Low-Solar Day | 45 min, empty at 17:45 | 4 h | 1.69 kWh | 0.00 kWh |

How the outage is modeled:

- **Critical load** is the app's always-on 0.4 kW base load. The panel also shows how long the same battery charge would run 1.5 kW and 3.0 kW, including the time it runs empty.
- **The battery** supplies at most 5 kW, counts discharge losses, and starts from its real charge at 17:00. An hour splits at the minute the battery runs dry.
- **The re-plan** bars flexible loads from the dark hours and uses a very high planning-only price there, so the optimizer saves battery for them. Bills always use the real tariff.
- **The naive bill is like for like.** Appliance energy the blackout blocked is bought back after 21:00 at the normal price. The EV restarts only in its allowed hours, and early-morning hours wrap within the same 24-hour day.

What it honestly shows:

- For a flex alert, nothing needs to move on any preset. The normal plan already avoids the expensive window.
- The outage plan can cost a little more than keeping the normal plan: $0.07 on Winter Peak Weekday, in return for 6.52 kWh left at 21:00 instead of 4.62.
- On Cloudy Low-Solar Day the critical load lasts all 4 hours, but the battery is empty when the grid returns.
- Above a zero carbon weight, a re-plan can cost a little more to cut CO2. The card states both changes, and says to keep the current plan when the re-plan is worse on both.
- If the sliders make evenings cheaper than nights, naive can win. The card then reads "Extra cost vs naive".
- At high carbon weights the greedy scheduler can leave the pool pump out. The card names the missing load, because the bill then looks lower than it should.

These are deterministic what-if scenarios, not predictions. Each displayed figure is rounded on its own. The panel is screen only, so the one-page printed shift card is unchanged.

## Forecast Uncertainty & Error-Budget Sensitivity Panel

The sensitivity panel answers the honest-AI question: "How robust is the ML-planned schedule when the forecast is wrong?" It applies deterministic perturbations to the on-device Ridge forecaster's solar and carbon predictions across 5 error levels:

| Error Level | Solar Multiplier | Carbon Multiplier | What it models |
|---|---|---|---|
| -20% | 0.80 | 0.80 | Over-optimistic forecast (predicted more solar / less carbon than reality) |
| -10% | 0.90 | 0.90 | Mildly over-optimistic forecast |
| Base | 1.00 | 1.00 | Unmodified ML forecast (matches forecast-vs-oracle evaluation) |
| +10% | 1.10 | 1.10 | Mildly over-pessimistic forecast |
| +20% | 1.20 | 1.20 | Over-pessimistic forecast (predicted less solar / more carbon than reality) |

At each error level, the panel:

1. Builds a perturbed forecast dataset (solar and carbon scaled by the level multiplier, clamped to zero minimum)
2. Runs the deterministic optimizer on the perturbed forecast (what the scheduler believes)
3. Evaluates the resulting placements on the **same realized actuals** via `solveFlows` (honest assessment)
4. Validates the realized schedule against actual constraints and counts violations
5. Computes realized telemetry (bill, carbon, peak import, on-peak kWh, solar self-consumption) on actuals

Each level reports exact daily bill ($), daily carbon (kg CO2), peak import kW, constraint violation count, bill and carbon savings vs baseline, and deltas vs the base forecast level. The base level (multiplier 1.0) exactly matches the existing forecast-vs-oracle ML-realized evaluation, verified by unit tests.

**Evaluated carbon weight (disclosed)**: at a bill-only carbon weight (lambda = 0) the optimizer's effective price is the tariff alone, so solar and carbon forecast perturbations cannot change any placement decision and the sweep is genuinely flat. The panel therefore evaluates the sweep at the user's carbon weight when forecast error changes schedule decisions there, and otherwise falls back to a disclosed balanced carbon weight (candidates 0.55 and 0.70 $/kg, verified against the real engine to expose forecast-error sensitivity on all 4 presets: 0.55 on Winter, Summer, and EV Road-Trip; 0.70 on Winter, EV Road-Trip, and Cloudy). The exact evaluated weight and the user's own weight are always stated in the panel weight note, the disclosure line, the CSV export (evaluation_lambda column), the JSON report, and the print card line. On the default Winter Peak Weekday load the panel shows real engine-computed variation: at the +10% and +20% levels the scheduler moves the water heater from the night window to the low-carbon midday window, changing the realized bill from $4.23 to $3.97/day (+10%) and $3.87/day (+20%), and carbon from 18.26 to 15.56 kg/day. The panel also honestly discloses that this midday move leaves no valid 6-hour slot for the pool pump, which the greedy optimizer leaves unscheduled at those levels (counted in the violation column with an explicit message), so the delta is never misread as the pump running cleaner.

The panel renders a pure-DOM SVG dual-axis line chart (zero `innerHTML`, pure `createElementNS`/`textContent`) plotting daily bill ($) on the left axis and daily carbon (kg CO2) on the right axis across the 5 error levels, with the base forecast highlighted by a vertical dashed marker. Five clickable >=44x44px error-level buttons let the user highlight any level in the chart and table. All SVG labels use theme-safe CSS custom properties verified at WCAG AA contrast in both light and dark themes.

**OWASP-safe CSV export**: the sensitivity CSV includes formula-injection neutralization per the OWASP CSV Injection prevention cheatsheet. Any cell whose first character is `=`, `+`, `-`, or `@` is prefixed with a single quote so spreadsheet applications treat it as text, not a formula. All numeric cells are formatted to fixed decimals and cannot begin with a formula trigger character.

**Honest disclosure**: forecast error levels are deterministic what-if scenarios, not predictions. Each level plans on its perturbed forecast and is evaluated on the same realized actuals, mirroring the deployment regime exactly. A compact 1-line sensitivity summary is included on the printable shift card.

## Development

```
npm test        # run 1314 deterministic tests (node --test, zero dependencies)
npm run check   # 61 static checks: syntax, external URLs, Math.random, dashes, paths
```

## AI disclosure

Per the 12 Days of AI rules (rule 2), significant AI use is disclosed here:

- AI coding tools wrote most of the code and tests. They were also used for brainstorming, research, and documentation.
- **The optimizer core is deterministic**, not machine learning. It is a greedy scheduler with improvement passes, fully explainable, zero model claims.
- **The ML forecaster is a real on-device model**: Ridge Regression trained in-browser on seeded synthetic data. Inference runs locally with no network calls. It is honestly labeled as trained on synthetic educational telemetry. Held-out metrics use recursive 24-hour rollout matching the deployment regime.

First commit December 25, 2026, one day before the submission period started.

## License

MIT. See `LICENSE`.
