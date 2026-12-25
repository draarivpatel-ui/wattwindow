# WattWindow

Zero-backend, offline-first home energy optimizer built for **12 Days of AI** (AI for Planet category).

WattWindow shows a homeowner their hourly time-of-use tariff curve next to their rooftop solar curve, lets them drag flexible loads (EV, home battery, dishwasher, laundry, pool pump, water heater) across a 24-hour grid, and runs a deterministic optimizer that re-plans the whole day to cut both the electric bill and carbon emissions, with before/after telemetry and CSV export.

## Quick start

No build step. No npm install. No server required.

```
# Option 1: open directly in a browser
open index.html

# Option 2: serve statically (any static server works)
python3 -m http.server 8000
# then visit http://localhost:8000
```

Deploy to GitHub Pages: push this repo, enable Pages on the `main` branch, done. The `.nojekyll` file ensures ES modules load correctly.

## Features

- **Interactive 24h tariff + solar + carbon chart** with peak-zone shading, hover inspection, and editable price sliders
- **Drag-and-drop schedule grid**: move appliance blocks across 24 hours with live constraint validation
- **Deterministic whole-home optimizer**: greedy block placement + 500 improvement passes, runs in under 50 ms
- **Battery simulation**: 10 kWh capacity, 5 kW charge/discharge, 90% round-trip efficiency, SoC tracked hourly
- **On-device ML forecaster**: Ridge Regression trained in-browser on 60 days of seeded synthetic telemetry (42 train / 18 held-out test days), with honest R^2, MAE, RMSE metrics vs a persistence baseline
- **Oracle vs ML toggle**: schedule on perfect foresight or on the ML forecast and see the exact dollar/CO2 gap
- **4 scenario presets**: Winter Peak Weekday, Summer Heatwave Peak, EV Road-Trip Night (56 kWh), Cloudy Low-Solar Day
- **Before/after telemetry cards**: bill, carbon, peak import, solar self-consumption, each with delta and percent change
- **CSV + JSON export**: 19-column schedule CSV, 5-row summary CSV, full JSON report
- **FNV-1a reproducibility hash**: same input always produces the same schedule hash, shown in the footer
- **6-step guided judge demo** with a reset button for reproducible live runs
- **Light/dark theme**, WCAG AA contrast, `prefers-reduced-motion` support, zero external URLs
- **Offline-first PWA**: service worker caches all assets; works from `file://` with DevTools offline mode

## Architecture

```
index.html              Single page, semantic HTML, zero external references
styles.css              Hand-rolled CSS, light + dark themes, no CDN fonts
manifest.webmanifest    PWA manifest
sw.js                   Scoped service worker (wattwindow-v1 cache prefix only)
.nojekyll               0-byte file for GitHub Pages ES module support
src/
  app.js                UI wiring: charts, grid, drag-drop, demo, exports
  engine/
    presets.js          4 scenario presets, seeded PRNG (mulberry32), constants
    constraints.js      Schedule validation: balance, SoC, windows, arbitrage
    optimizer.js        Deterministic scheduler + baseline + telemetry
    ml-forecast.js      Ridge Regression (Gaussian elimination), synthetic data
    export.js           CSV generation, FNV-1a hash, JSON report
tests/
  engine.test.mjs       Presets, constraints, energy balance, battery, EV, windows
  determinism-ml.test.mjs  Hash, CSV format, Ridge Regression, ML metrics
scripts/
  check.mjs             Static checks: syntax, URLs, Math.random, dashes, paths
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
- Charge/discharge capped at 5 kW; 90% round-trip efficiency (eta_c = eta_d = sqrt(0.9))
- No grid arbitrage: export only from excess solar or battery discharge, never from grid import
- Non-splittable blocks fully inside allowed windows; EV cumulative energy by 07:00 meets target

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

**Baseline** (the unoptimized schedule the optimizer beats): EV starts 18:00, dishwasher 19:00, laundry 17:00, water heater 17:00, pool pump 12:00. Most flexible load lands in the 16:00-21:00 peak on purpose.

## The ML forecaster

A genuine Ridge Regression model trained entirely in the browser:

- **Solver**: closed-form normal equations `(X^T X + alpha I)^-1 X^T y` via Gaussian elimination with partial pivoting
- **Features** (20 per hour): 4 Fourier harmonics of hour-of-day, cloud cover, normalized temperature, clear-sky elevation proxy, weekend flag, lagged irradiance, 5 time-of-day bucket indicators, 2 interaction terms
- **Training data**: 60 days of seeded synthetic weather/irradiance/grid-carbon telemetry (mulberry32 PRNG, fixed seed), split chronologically into 42 train days and 18 held-out test days
- **Targets**: next-24h hourly solar kW and grid carbon intensity (kg CO2/kWh)
- **Honest metrics**: held-out MAE, RMSE, R^2 for both models, plus comparison against a persistence baseline

The training data is **synthetic educational telemetry**, clearly labeled as such in the UI. It exists to demonstrate that on-device ML inference works offline with zero network calls. It is not real grid data.

## Telemetry definitions

- `bill_usd` = sum(import_h * price_h) - sum(export_h * feedIn_h)
- `carbon_kg` = sum(import_h * carbon_h) - sum(export_h * carbon_h) (exports credited at same-hour intensity)
- `peak_import_kw` = max grid import during 16:00-21:00
- `solar_self_consumption_pct` = on-site solar use / total solar generation
- `on_peak_import_kwh` = total grid import during 16:00-21:00

Carbon intensity values are illustrative, not measured grid data.

## CSV export formats

`wattwindow_schedule.csv` (19 columns, 24 rows + header):

```
hour,price_usd_per_kwh,feed_in_usd_per_kwh,solar_kw,grid_import_kw,grid_export_kw,battery_charge_kw,battery_discharge_kw,battery_soc_pct,ev_kw,dishwasher_kw,laundry_kw,pool_pump_kw,water_heater_kw,base_load_kw,total_load_kw,grid_carbon_kg_per_kwh,hour_cost_usd,hour_carbon_kg
```

`wattwindow_summary.csv` (5 metric rows + header):

```
metric,baseline,optimized,delta,delta_pct
bill_usd,...
carbon_kg,...
peak_import_kw,...
solar_self_consumption_pct,...
on_peak_import_kwh,...
```

## Reproducibility

Every schedule produces an FNV-1a 32-bit hash over the canonical CSV string. The same dataset + lambda + schedule source always produces the same hash, displayed in the UI footer and embedded in the JSON report. There is zero `Math.random()` anywhere in the codebase; all synthetic data uses a seeded mulberry32 PRNG.

## Development

```
npm test        # run 321 deterministic tests (node --test, zero dependencies)
npm run check   # static checks: syntax, external URLs, Math.random, dashes, paths
```

## AI disclosure

Per the 12 Days of AI rules (rule 2), significant AI use is disclosed here:

- **AI coding assistants** were used for brainstorming, coding, research, and documentation throughout development.
- **The optimizer core is deterministic**, not machine learning. It is a greedy scheduler with improvement passes, fully explainable, zero model claims.
- **The ML forecaster is a real on-device model**: Ridge Regression trained in-browser on seeded synthetic data. Inference runs locally with no network calls. It is honestly labeled as trained on synthetic educational telemetry.

## License

MIT. See `LICENSE`.
