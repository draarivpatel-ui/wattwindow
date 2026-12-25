# WattWindow: Devpost Submission Pack

**Hackathon**: 12 Days of AI (https://12-days-of-ai.devpost.com/)
**Category**: AI for Planet (Environment & Sustainability)
**Entry type**: Solo
**Tagline**: See your energy. Shift your load. Shrink your footprint.

## Problem

Households on time-of-use electricity rates overpay massively by running flexible loads (EV charging, dishwashers, laundry, pool pumps, water heaters) during the 4 PM to 9 PM peak window, when electricity costs 4x off-peak prices and grid carbon intensity spikes as peaker plants come online. A typical home can waste hundreds of dollars per year and hundreds of kg of CO2 per year simply because nobody showed them when to run their appliances. Existing solutions require smart-home hardware, cloud subscriptions, or utility-specific apps. Renters and budget-conscious homeowners are locked out.

## Solution

WattWindow is a zero-backend, offline-first web app that runs entirely in the browser. It shows the homeowner their hourly price curve next to their rooftop solar curve, lets them drag flexible appliance blocks across a 24-hour grid with live constraint validation, and runs a deterministic optimizer that re-plans the entire day to minimize both cost and carbon. Before/after telemetry cards quantify the impact in dollars, kg CO2, peak kW, and solar self-consumption. One click exports the schedule as CSV. A reproducibility hash proves the same input always produces the same plan.

An on-device Ridge Regression model, trained in-browser on 60 days of seeded synthetic telemetry, forecasts next-24h solar and grid carbon. A toggle lets the user schedule on perfect foresight (oracle) or on the ML forecast, and see the exact dollar and CO2 gap between the two. All inference runs locally with zero network calls.

## Innovation

1. **Deterministic optimizer with a reproducibility hash**: same input always produces a byte-identical schedule, verified by an FNV-1a hash shown in the UI. This is a trust feature rarely seen in consumer energy tools.
2. **Zero-backend architecture**: no server, no accounts, no API keys, no tracking. Runs from `file://` or any static host. Works fully offline via service worker.
3. **Honest on-device ML**: a genuine Ridge Regression model (closed-form normal equations solved via Gaussian elimination with partial pivoting) trained in the browser, with held-out test metrics displayed alongside a persistence baseline. The synthetic training data is clearly labeled as educational telemetry.
4. **Oracle vs ML comparison**: users can toggle between perfect-foresight scheduling and ML-forecast scheduling and see the exact "Forecast Value" gap in dollars and CO2, making the cost of uncertainty tangible.
5. **Interactive drag-and-drop constraint validation**: appliance blocks snap to hours, violations render in red with human-readable reasons, and telemetry recalculates instantly.

## Impact

Measured on the Winter Peak Weekday preset (see README for full numbers across all 4 presets):

- **Bill reduction**: the optimizer strictly beats the baseline on cost across all 4 scenario presets
- **Carbon reduction**: flexible loads move out of high-carbon peak hours into low-carbon solar or overnight windows
- **Peak import reduction**: battery discharge and load shifting shave the 16:00-21:00 peak
- **Solar self-consumption increase**: more rooftop solar used on-site instead of exported at low feed-in rates

Target audience: any household on a time-of-use tariff with flexible loads and optional rooftop solar or a home battery. The app requires zero hardware, zero installation, and zero technical knowledge. Annualized savings are shown on every telemetry card.

## Demonstration (2 to 4 minute video script outline)

**Step 1 (0:00-0:25) - Problem**: Show the tariff chart with the red 16:00-21:00 peak zone. Caption: "Peak power costs 4x off-peak. Most homes run their biggest loads right in this window."

**Step 2 (0:25-0:50) - Baseline**: Press "Load Baseline". Show EV at 18:00, dishwasher at 19:00, laundry at 17:00, all inside peak. Point at the high daily bill and carbon in the telemetry cards.

**Step 3 (0:50-1:15) - Drag to explore**: Drag the dishwasher block from 19:00 into the midday solar window. Show live telemetry update and the constraint validation (red for invalid, normal for valid).

**Step 4 (1:15-1:45) - On-device ML**: Scroll to the ML panel. Show held-out R^2 scores for solar and carbon. Toggle "Schedule Source" to ML Forecast. Show the dashed forecast line overlaid on actuals. Mention: "Trained entirely in your browser on seeded synthetic data. No network."

**Step 5 (1:45-2:15) - Optimize**: Press "Optimize My Day". Show blocks rearranging, battery SoC line animating, telemetry cards flipping from red to green. Point at the reproducibility hash: "Same input, same hash, every time."

**Step 6 (2:15-2:45) - Impact and export**: Show before/after cards side by side. Click "Download Schedule CSV" and "Download Summary CSV". Open the summary in a spreadsheet. Close on the footer: "Zero backend. Zero tracking. Fully offline."

**Step 7 (2:45-3:00) - Close**: Show the 4 scenario presets. "WattWindow works across winter peaks, summer heatwaves, EV road-trip nights, and cloudy low-solar days. Your energy, optimized, deterministic, offline."

## AI disclosure (per rule 2)

- **AI coding assistants** were used for brainstorming, coding, research, and documentation throughout the development process.
- **The optimizer core is deterministic**, not machine learning. It uses greedy placement plus deterministic improvement passes. No model claims are made about it.
- **The ML forecaster is a real on-device model**: Ridge Regression trained in-browser on seeded synthetic educational telemetry. It runs locally with zero network calls. Training data is clearly labeled as synthetic in the UI and README.
- All AI use is disclosed here and in the README per the hackathon rules.

## Technical highlights

- **Zero runtime dependencies**: plain HTML, CSS, and ES modules. No Vite, no React, no npm packages, no CDN fonts, no external URLs.
- **321 deterministic tests** covering energy balance, battery constraints, EV deadlines, window bounds, arbitrage prevention, hash determinism, CSV format, ML metrics, and more.
- **Static check script** verifying: syntax, zero external URLs, zero `Math.random()`, zero absolute paths, zero em/en dashes, 0-byte `.nojekyll`, MIT license, ES module resolution.
- **Performance**: optimizer runs in under 50 ms for the full 24-hour horizon.
- **Accessibility**: WCAG AA contrast, light/dark themes, `prefers-reduced-motion` support, semantic HTML, skip link, ARIA labels.
- **Offline-first PWA**: scoped service worker (`wattwindow-v1` cache prefix only), web app manifest, works from `file://`.

## Repository structure

```
index.html              Single-page app, semantic HTML
styles.css              Light + dark themes, zero external fonts
manifest.webmanifest    PWA manifest
sw.js                   Scoped service worker
.nojekyll               GitHub Pages ES module support
LICENSE                 MIT
README.md               Full documentation
src/
  app.js                UI wiring
  engine/
    presets.js          Scenario presets + seeded PRNG
    constraints.js      Schedule validation
    optimizer.js        Deterministic scheduler
    ml-forecast.js      Ridge Regression forecaster
    export.js           CSV + JSON + FNV-1a hash
tests/                  321 deterministic tests
scripts/check.mjs       Static analysis checks
```

## How to run

```
# No build step required
open index.html

# Or serve statically
python3 -m http.server 8000

# Run tests
npm test

# Run static checks
npm run check
```

## License

MIT.
