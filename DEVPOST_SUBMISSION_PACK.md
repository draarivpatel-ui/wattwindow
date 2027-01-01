# WattWindow: Devpost Submission Pack

**Hackathon**: 12 Days of AI (https://12-days-of-ai.devpost.com/)
**Category**: AI for Planet (Environment & Sustainability)
**Entry type**: Solo
**Live Demo**: https://aariv.xyz/wattwindow/
**Repo**: https://github.com/draarivpatel-ui/wattwindow
**Demo Video**: https://youtu.be/j5gBSQEAcoM

Track: AI for Planet

Your car and water heater could wait until night. See what that saves, hour by hour.

Your car and your water heater could both wait until the middle of the night. What would that save?

Try it. Open https://aariv.xyz/wattwindow/ and press Optimize My Day. On the sample winter weekday the same home, with the same solar panels and battery, goes from $12.46 to $4.19 for the day. No job gets less power. The car and the water heater move to after midnight, the dishwasher waits until 9 PM, and the battery carries the evening. Then drag one hour of car charging back to 6 PM and watch the bill climb.

The home, the prices and the weather are made up samples, so this is not a saving measured in a real house.

## Problem

Households on time-of-use electricity rates pay more when they run flexible loads (EV charging, dishwashers, laundry, pool pumps, water heaters) during the 4 PM to 9 PM peak window, when electricity in the sample rates costs 4x the night price and grid carbon intensity spikes as peaker plants come online. Few people see those prices hour by hour, so nothing tells them which jobs could simply wait.

## Solution

WattWindow is a zero-backend, offline-first web app that runs entirely in the browser. It shows the homeowner their hourly price curve next to their rooftop solar curve, lets them drag flexible appliance blocks across a 24-hour grid with live constraint validation, and runs a deterministic optimizer that re-plans the entire day to minimize both cost and carbon. Before/after telemetry cards quantify the impact in dollars, kg CO2, peak kW, on-peak kWh shifted, and solar self-consumption. One click exports the schedule as CSV. A reproducibility hash proves the same input always produces the same plan.

An on-device Ridge Regression model, trained in-browser on 60 days of seeded synthetic telemetry, forecasts next-24h solar and grid carbon. A toggle lets the user schedule on perfect foresight (oracle) or on the ML forecast. The ML-planned schedule is evaluated against realized actuals, and the honest "Value of Perfect Foresight" gap is shown in dollars and CO2. All inference runs locally with zero network calls.

## Innovation

1. **Deterministic optimizer with a reproducibility hash**: same input always produces a byte-identical schedule, verified by an FNV-1a hash shown in the UI. This is a trust feature rarely seen in consumer energy tools.
2. **Zero-backend architecture**: no server, no accounts, no API keys, no tracking. Runs on any static HTTP host. Works fully offline via service worker after first visit.
3. **Honest on-device ML with zero target leakage**: a genuine Ridge Regression model (closed-form normal equations solved via Gaussian elimination with partial pivoting) trained in the browser. The forecast context builder reads only day-ahead weather forecast data, never realized solar or carbon (verified by unit tests with nulled actuals). Held-out metrics use recursive 24-hour rollout matching the deployment regime, displayed alongside a zero-leakage persistence baseline.
4. **Honest forecast-vs-oracle comparison**: the ML-planned schedule is evaluated against realized actuals (not against forecast numbers), and the "Value of Perfect Foresight" gap is computed on the same actuals for both schedules, making the cost of uncertainty tangible and honest.
5. **Interactive drag-and-drop constraint validation**: appliance blocks snap to hours, violations render in red with human-readable reasons, telemetry recalculates instantly. Fully keyboard-operable with screen-reader support.
6. **Storage & Shifting Attribution Comparator**: runs the deterministic optimizer live across 3 storage configurations (0 kWh, 10 kWh, 20 kWh) on the active scenario. Separates "Smart Appliance Shifting Savings" from "Additional Home Battery Savings" with exact engine-computed numbers, an inline SVG comparison chart, and 3 attribution cards. Answers the #1 homeowner question: "How much of my savings comes from smart shifting with no battery vs adding a home battery?" Monotonicity guaranteed by construction (best-achievable-with-at-most-N-kWh). Included in the printable shift card and JSON export.
7. **Bill vs Carbon Pareto Frontier Explorer** (new in v7, crossover-spanning grid in v10): sweeps the carbon weight (lambda, $/kg CO2) across 5 settings chosen to span the schedule crossover thresholds found by a fine engine sweep (0.00 Bill-First, 0.25 Cost-Leaning, 0.60 Balanced, 0.70 Carbon-Leaning, 2.50 Carbon-First), running the deterministic optimizer live at each setting. Every preset shows 3 distinct bill/carbon outcomes (the maximum the optimizer produces over the whole lambda range), byte-identical duplicate weights are honestly labeled and render faded, and any appliance the greedy scheduler leaves unscheduled at high carbon weights is disclosed on the point. Renders a pure-DOM SVG scatter chart plotting Daily Bill vs Daily Carbon with the active point highlighted, 5 clickable >=44x44px preset buttons for instant re-optimization, and a summary table with exact bill, carbon, savings, and the real climate-economics metric: marginal abatement cost ($/tonne CO2 avoided). Co-benefit points where carbon drops for zero extra cost are honestly labeled. Included in the printable shift card and JSON export.
8. **Winter Peak-Demand & Grid-Event Resilience Simulator** (new in v8): stress-tests the optimized schedule against 4 deterministic 4-hour winter grid-emergency scenarios (Peak Demand Alert, Extreme Cold Snap, Transformer Brownout Cap with a hard 3.0 kW import ceiling, Winter Evening Ramp). Compares Baseline Unshifted Load, WattWindow Shifted Load, and Shifted + Battery Reserve on exact kW peak clipping, grid-stress kWh shed, bill surge avoided ($), and CO2 avoided (kg). All strategies plan on the base tariff (the event is a surprise); only the reserve strategy's battery knows the event window and holds capacity for it. Renders a pure-DOM SVG line chart with the event window shaded, 4 clickable >=44x44px scenario buttons, and a comparison table. Includes honest disclosure that modeled grid events are deterministic planning scenarios, not predictions, and honestly shows edge cases where bill-optimized scheduling can increase grid stress during unexpected events. A compact 1-line resilience summary is included on the printable shift card.
9. **Forecast Uncertainty & Error-Budget Sensitivity Panel** (new in v9, disclosed balanced-weight evaluation in v10, base-degradation disclosure in v10.1): answers the question "How robust is the ML-planned schedule when the forecast is wrong?" Applies deterministic +/-10% / +/-20% perturbations to the on-device Ridge forecaster's solar and carbon predictions across 5 error levels. At each level the deterministic optimizer re-plans on the perturbed forecast, then the plan is evaluated on the same realized actuals. At the default bill-only weight (lambda = 0) forecast error cannot move any placement decision, so the panel evaluates at a disclosed balanced carbon weight (0.55 or 0.70 $/kg, verified non-flat on all 4 presets) and states the exact evaluated weight in the panel, CSV export (evaluation_lambda column), JSON report, and print card. On the default Winter Peak Weekday load the +10%/+20% levels move the water heater to the low-carbon midday window (realized bill $4.23 -> $3.97/day at +10% and $3.87/day at +20%, carbon 18.26 -> 15.56 kg/day), and the panel honestly discloses that this leaves the pool pump unscheduled at those levels. In v10.1, when the reference base forecast level itself leaves an appliance unscheduled (e.g. Summer Heatwave pool pump at the fallback weight), an explicit note surfaces in the panel and print line so all deltas vs base are transparently interpreted against an already-degraded reference schedule. Renders a pure-DOM SVG dual-axis line chart plotting daily bill ($) and daily carbon (kg CO2) across the error spectrum with the base forecast highlighted, 5 clickable >=44x44px error-level buttons, and a summary table with exact bill, carbon, peak import, constraint violation counts (including optimizer-unscheduled appliances), and deltas vs the base forecast. Includes OWASP-safe CSV export with formula-injection neutralization and a 1-line sensitivity summary on the printable shift card. Every number is computed live by the engine with zero fabricated values.
10. **Grid Shock and Outage Comparator** (new in v11): the optimizer re-plans the active day for a price-doubling flex alert, a 60% solar drop and a 17:00-21:00 blackout, next to the normal day. On Winter Peak Weekday the flex alert pushes the naive bill to $19.60 while the plan stays at $4.19. In the blackout, the naive home's battery is empty at 18:45, while the re-planned home keeps its 0.4 kW critical load on for all 4 hours with 6.52 kWh left. The naive bill includes buying back the energy the blackout blocked, so the comparison is fair. One click previews each shock schedule without changing the user's plan.

## Impact

Measured across all 4 scenario presets (see README for full verified numbers table):

| Preset | Baseline Bill | Optimized Bill | Bill Savings | Baseline CO2 | Optimized CO2 | ML-vs-Oracle Gap |
|---|---|---|---|---|---|---|
| Winter Peak Weekday | $12.46 | $4.19 | 66% | 25.40 kg | 18.01 kg | +$0.02/day |
| Summer Heatwave Peak | $12.40 | $2.94 | 76% | 22.60 kg | 12.76 kg | +$0.00/day |
| EV Road-Trip Night | $14.03 | $5.98 | 57% | 31.76 kg | 24.19 kg | +$0.10/day |
| Cloudy Low-Solar Day | $14.21 | $5.32 | 63% | 32.08 kg | 23.31 kg | +$0.00/day |

- **Bill reduction**: 57-76% across all 4 presets; the optimizer strictly beats the baseline on cost everywhere
- **Carbon reduction**: 23.8-43.6% reduction in grid carbon across all presets
- **Peak import reduction**: optimized peak import drops to 0.00 kW (from 13.10 kW baseline) on all presets
- **On-peak energy shifted**: 28-35 kWh moved off the 16:00-21:00 peak window on every preset (headline before/after metric)
- **Solar self-consumption**: optimized self-consumption ranges 48.0%-100.0% across presets (baseline range 49.5%-100.0%). Maintained or improved on 3 of 4 presets (Winter 77.4%→77.4%, EV Road-Trip 83.7%→89.6%, Cloudy 100.0%→100.0%), with a minor 1.5 percentage-point trade-off on Summer Heatwave Peak (49.5% baseline → 48.0% optimized) where the daily bill drops 76%
- **ML forecast honesty**: ML-planned schedules evaluated on actuals have zero constraint violations and strictly beat baseline on bill across all 4 presets; the Value of Perfect Foresight gap is non-negative everywhere
- **Storage attribution** (new in v6): comparing shifting with no battery (0 kWh) to a home that has the 10 kWh battery but does not shift (baseline), shifting delivers 81.5-93.9% of total bill savings depending on preset (engine-verified: 86.5% Winter, 93.9% Summer, 81.5% EV Road-Trip, 87.3% Cloudy). On Winter Peak Weekday, shifting with no battery saves $7.15/day ($2,611/yr) vs the unshifted 10 kWh baseline, while adding a 10 kWh battery saves an additional $1.12/day ($407/yr). Doubling to 20 kWh adds $0.00/day on Winter and Summer presets (the optimizer already captures all arbitrage with 10 kWh) but adds $0.82/day on EV Road-Trip Night and $0.71/day on Cloudy Low-Solar Day. This gives homeowners the exact data they need to decide whether a battery purchase is worth it for their specific tariff and usage pattern.
- **Pareto frontier** (new in v7, crossover-spanning grid in v10): the Bill vs Carbon frontier explorer shows the exact marginal abatement cost ($/tonne CO2) of moving from bill-first optimization toward carbon-first optimization across 5 carbon-weight settings that span the engine's schedule crossover thresholds (0.00, 0.25, 0.60, 0.70, 2.50 $/kg). Every preset shows 3 distinct outcomes; duplicate weights and optimizer-unscheduled appliances are honestly labeled. Homeowners see honestly whether carbon reduction costs extra money or is a co-benefit (saves both). Every number is computed live by the deterministic optimizer on the active scenario.
- **Grid-event resilience** (new in v8): the resilience simulator shows exactly how much peak kW a household can clip, how many grid-stress kWh it can shed, and how much bill surge and CO2 it can avoid during a 4-hour winter grid emergency, comparing unshifted load vs WattWindow shifting vs shifting plus battery reserve. On Winter Peak Weekday during a Peak Demand Alert (17:00-21:00), the baseline naive schedule imports 29.91 kWh at a 13.10 kW peak during the event; WattWindow shifting eliminates event-window import entirely by moving flexible loads to off-peak hours. During a Transformer Brownout Cap (3.0 kW hard ceiling, 18:00-22:00), the baseline schedule causes 25.11 kWh of unserved load (brownout) while the shifted schedule avoids it completely. The simulator honestly discloses that modeled events are deterministic planning scenarios, not predictions, and shows edge cases where bill-optimized scheduling can increase grid stress during unexpected events.

Target audience: any household on a time-of-use tariff with flexible loads and optional rooftop solar or a home battery. The app requires zero hardware, zero installation, and zero technical knowledge. Annualized savings are shown on every telemetry card.

## Demonstration (2 to 4 minute video script outline)

**Step 1 (0:00-0:25) - Problem**: Show the tariff chart with the red 16:00-21:00 peak zone. Caption: "Peak power costs 4x off-peak. Most homes run their biggest loads right in this window."

**Step 2 (0:25-0:50) - Baseline**: Press "Load Baseline". Show EV at 18:00, dishwasher at 19:00, laundry at 17:00, all inside peak. Point at the high daily bill and carbon in the telemetry cards.

**Step 3 (0:50-1:15) - Drag to explore**: Drag the dishwasher block from 19:00 into the midday solar window. Show live telemetry update and the constraint validation (red for invalid, normal for valid). Mention keyboard support: "Arrow keys work too."

**Step 4 (1:15-1:45) - On-device ML**: Scroll to the ML panel. Show recursive held-out R^2 scores for solar and carbon alongside the persistence baseline. Toggle "Schedule Source" to ML Forecast. Show the dashed forecast line overlaid on actuals. Mention: "Trained entirely in your browser on seeded synthetic data. Evaluated via recursive rollout. No network."

**Step 5 (1:45-2:15) - Optimize**: Press "Optimize My Day". Show blocks rearranging, battery SoC line animating, telemetry cards flipping from red to green. Point at the reproducibility hash: "Same input, same hash, every time."

**Step 6 (2:15-2:45) - Impact and export**: Show before/after cards side by side. Click "Download Schedule CSV" and "Download Summary CSV". Open the summary in a spreadsheet. Close on the footer: "Zero backend. Zero tracking. Fully offline."

**Step 7 (2:45-3:00) - Close**: Show the 4 scenario presets. "WattWindow works across winter peaks, summer heatwaves, EV road-trip nights, and cloudy low-solar days. Your energy, optimized, deterministic, offline."

## AI disclosure (per rule 2)

- AI coding tools wrote most of the code and tests. They were also used for brainstorming, research, and documentation.
- **The optimizer core is deterministic**, not machine learning. It uses greedy placement plus deterministic improvement passes. No model claims are made about it.
- **The ML forecaster is a real on-device model**: Ridge Regression trained in-browser on seeded synthetic educational telemetry. It runs locally with zero network calls. Training data is clearly labeled as synthetic in the UI and README. Held-out metrics use recursive 24-hour rollout matching the deployment regime, with zero target leakage (verified by unit tests).
- All AI use is disclosed here and in the README per the hackathon rules.

## Technical highlights

- **Zero runtime dependencies**: plain HTML, CSS, and ES modules. No Vite, no React, no npm packages, no CDN fonts, no external URLs.
- **1314 deterministic tests** covering energy balance, battery constraints, SoC trajectory validation, EV deadlines, window bounds (half-open semantics), arbitrage prevention, hash determinism, CSV format, recursive ML metrics, zero-leakage forecast context, forecast-vs-oracle evaluation on actuals, live verdict formatter across all presets and interaction states, WCAG text and border contrast ratios across both themes, service worker cache scoping with ignoreSearch and synchronous waitUntil behavior, skip-link and radio input touch target sizes, shareable plan link hash round-trip and hostile input rejection, print shift card content accuracy and native beforeprint support, zero src/ diff verification, 3-tier storage attribution monotonicity and exact breakdown, 5-weight Pareto frontier optimizer parity and marginal abatement cost math, 4-scenario grid-event resilience 3-strategy comparison with reserve solver battery behavior, grid cap enforcement, negative-delta display formatting (R2 regression), delta color specificity (R3 regression), unserved cell color specificity with WCAG AA contrast verification (R4 regression), 5-level forecast uncertainty sensitivity sweep with perturbed-forecast planning and actuals evaluation, OWASP CSV formula neutralization, grid-shock re-planning with hourly blackout energy balance, optimize() placements/rows consistency, and more. **1314 tests total**.
- **Static check script** (61 checks) verifying: syntax, zero external URLs, zero `Math.random()`, zero absolute paths, zero em/en dashes, 0-byte `.nojekyll`, MIT license, ES module resolution.
- **Performance**: optimizer runs in under 50 ms for the full 24-hour horizon.
- **Accessibility**: WCAG AA contrast, light/dark themes, `prefers-reduced-motion` support, semantic HTML, skip link, ARIA labels, keyboard-operable schedule grid with live screen-reader announcements.
- **Offline-first PWA**: scoped service worker (`wattwindow-v20-static` cache prefix only), web app manifest. Requires HTTP(S) for ES modules and service workers (standard browser security model).
- **Zero-backend sharing**: "Copy Plan Link" encodes the full household plan into a validated URL hash. No server, no account, no database. The link itself is the state.
- **Printable shift card**: one click renders an ink-friendly refrigerator card with tonight's optimized appliance windows, exact dollar and CO2 savings, and peak hours to skip. In v10.1 the 1-page claim is enforced by CSS (`@page size: auto`, `break-inside: avoid` on every section, tightened metrics) and verified by an automated Chromium CDP print-to-PDF check (`scripts/print-verify.mjs`): `pdfinfo` reports `Pages: 1` for both US Letter and A4 across all 4 presets in both light and dark themes, with 0 console errors and 0px horizontal overflow at 320x700, 390x844, and 1280x800.

## Repository structure

```
index.html              Single-page app, semantic HTML
styles.css              Light + dark themes, zero external fonts, @media print card
manifest.webmanifest    PWA manifest
sw.js                   Scoped service worker (v20-static cache)
share.js                Shareable plan link (#home= hash) + Copy button
print-card.js           Printable refrigerator shift card (incl. attribution + pareto + resilience + sensitivity summary)
.nojekyll               GitHub Pages ES module support
LICENSE                 MIT
README.md               Full documentation with verified numbers
src/
  app.js                UI wiring
  engine/
    presets.js          Scenario presets + seeded PRNG + weather forecasts
    constraints.js      Schedule validation (incl. SoC trajectory)
    optimizer.js        Deterministic scheduler + forecast-vs-oracle eval
    ml-forecast.js      Ridge Regression forecaster + recursive eval
    export.js           CSV + JSON + FNV-1a hash
    verdict.js          Pure live-verdict formatter
    attribution.js      3-tier storage attribution comparator
    pareto.js           5-weight crossover-spanning Bill vs Carbon Pareto frontier with marginal abatement cost
    resilience.js       4-scenario grid-event resilience simulator (3-strategy comparison)
    shocks.js           Grid shock and outage comparator with battery islanding
    sensitivity.js      5-level forecast uncertainty sensitivity sweep with disclosed evaluated weight + OWASP-safe CSV export
tests/                  1314 deterministic tests (engine, determinism-ml, verdict, contrast, sw, share-print, attribution, pareto, resilience, sensitivity, shocks, copy-accuracy, preset-freshness, placements-consistency)
  v12-regressions.test.mjs v12 adversarial audit P1/P2 regression tests: zero-battery NaN guard, unified CSV sanitization, unschedulable appliance detection, SW v20
scripts/check.mjs       Static analysis checks (61 checks)
scripts/print-verify.mjs  Chromium CDP print-to-PDF verification: 1-page Letter+A4 across all presets/themes
scripts/print-verify-driver.py  Playwright driver for print-verify.mjs
```

## How to run

```
# Serve statically (required: browsers block ES modules over file://)
python3 -m http.server 8000
# then visit http://localhost:8000

# Run tests
npm test

# Run static checks
npm run check
```

## License

MIT.
