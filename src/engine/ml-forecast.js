// WattWindow on-device ML forecaster.
// Genuine Ridge Regression trained in-browser on seeded synthetic data.
// Closed-form normal equations solved via Gaussian elimination with partial pivoting.
// Zero network calls. Zero Math.random(). Fully deterministic.

import { mulberry32, HOURS } from './presets.js';

// ---------------------------------------------------------------------------
// Matrix utilities
// ---------------------------------------------------------------------------

function matTranspose(A) {
  const rows = A.length;
  const cols = A[0].length;
  const T = [];
  for (let j = 0; j < cols; j++) {
    T.push(new Array(rows));
    for (let i = 0; i < rows; i++) T[j][i] = A[i][j];
  }
  return T;
}

function matMul(A, B) {
  const n = A.length;
  const m = B[0].length;
  const p = B.length;
  const C = [];
  for (let i = 0; i < n; i++) {
    C.push(new Array(m).fill(0));
    for (let k = 0; k < p; k++) {
      for (let j = 0; j < m; j++) {
        C[i][j] += A[i][k] * B[k][j];
      }
    }
  }
  return C;
}

function matVecMul(A, x) {
  const n = A.length;
  const m = x.length;
  const out = new Array(n).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < m; j++) {
      out[i] += A[i][j] * x[j];
    }
  }
  return out;
}

// Gaussian elimination with partial pivoting to solve Ax = b
function solveLinearSystem(A, b) {
  const n = A.length;
  // Augmented matrix
  const M = [];
  for (let i = 0; i < n; i++) {
    M.push([...A[i], b[i]]);
  }

  for (let col = 0; col < n; col++) {
    // Partial pivoting: find row with max absolute value in this column
    let maxRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let row = col + 1; row < n; row++) {
      if (Math.abs(M[row][col]) > maxVal) {
        maxVal = Math.abs(M[row][col]);
        maxRow = row;
      }
    }
    // Swap
    if (maxRow !== col) {
      const tmp = M[col];
      M[col] = M[maxRow];
      M[maxRow] = tmp;
    }

    const pivot = M[col][col];
    if (Math.abs(pivot) < 1e-12) continue; // singular, skip

    for (let row = col + 1; row < n; row++) {
      const factor = M[row][col] / pivot;
      for (let k = col; k <= n; k++) {
        M[row][k] -= factor * M[col][k];
      }
    }
  }

  // Back substitution
  const x = new Array(n).fill(0);
  for (let i = n - 1; i >= 0; i--) {
    let sum = M[i][n];
    for (let j = i + 1; j < n; j++) {
      sum -= M[i][j] * x[j];
    }
    x[i] = Math.abs(M[i][i]) > 1e-12 ? sum / M[i][i] : 0;
  }
  return x;
}

// ---------------------------------------------------------------------------
// Ridge Regression
// ---------------------------------------------------------------------------

export class RidgeRegression {
  constructor(alpha = 1.0) {
    this.alpha = alpha;
    this.weights = null;
    this.featureCount = 0;
  }

  // X: array of feature vectors, y: array of targets
  fit(X, y) {
    const n = X.length;
    const d = X[0].length;
    this.featureCount = d;

    // Add bias term (column of 1s)
    const Xb = X.map((row) => [1, ...row]);

    // X^T X
    const Xt = matTranspose(Xb);
    const XtX = matMul(Xt, Xb);

    // Add alpha * I (but not for bias term)
    for (let i = 1; i < d + 1; i++) {
      XtX[i][i] += this.alpha;
    }

    // X^T y
    const Xty = matVecMul(Xt, y);

    // Solve (X^T X + alpha I) w = X^T y
    this.weights = solveLinearSystem(XtX, Xty);
    return this;
  }

  predictOne(x) {
    if (!this.weights) throw new Error('Model not fitted');
    const xb = [1, ...x];
    let sum = 0;
    for (let i = 0; i < xb.length; i++) {
      sum += this.weights[i] * xb[i];
    }
    return sum;
  }

  predict(X) {
    return X.map((x) => this.predictOne(x));
  }
}

// ---------------------------------------------------------------------------
// Feature engineering
// ---------------------------------------------------------------------------

// Build feature vector for a given hour + weather context.
// Features: hour Fourier harmonics (4 orders), cloud cover, temperature,
// clear-sky elevation proxy, weekday/weekend proxy, lagged irradiance,
// time-of-day bucket indicators for step-change capture.
// All inputs must be available at forecast time (no realized actuals).
export function buildFeatures(hour, context) {
  const h = hour;
  const angle = (2 * Math.PI * h) / 24;
  const cloud = context.cloudCover !== undefined ? context.cloudCover : 0.3;
  const temp = context.temperature !== undefined ? context.temperature : 15;
  const isWeekend = context.isWeekend ? 1 : 0;
  const laggedIrr = context.laggedIrradiance !== undefined ? context.laggedIrradiance : 0;

  // Clear-sky elevation proxy: sinusoidal peaking at solar noon (hour 13)
  const elevationProxy = Math.max(0, Math.sin((Math.PI * (h - 6)) / 12));

  // Nonlinear cloud transmittance proxy: matches physical behavior where
  // thin clouds attenuate less than thick clouds (exponential-ish decay)
  const cloudTransmittance = 1 - 0.75 * Math.pow(cloud, 1.35);

  // Temperature derating proxy: panel efficiency drops above 25C
  const tempDerating = 1 - 0.004 * Math.max(0, temp - 25);

  // Time-of-day bucket indicators (1-hot style) to capture step changes
  const isNight = h < 6 ? 1 : 0;
  const isMorning = h >= 6 && h < 10 ? 1 : 0;
  const isMidday = h >= 10 && h < 16 ? 1 : 0;
  const isPeak = h >= 16 && h < 21 ? 1 : 0;
  const isLateEvening = h >= 21 ? 1 : 0;

  return [
    Math.sin(angle), // hour harmonic 1
    Math.cos(angle), // hour harmonic 1
    Math.sin(2 * angle), // hour harmonic 2
    Math.cos(2 * angle), // hour harmonic 2
    Math.sin(3 * angle), // hour harmonic 3
    Math.cos(3 * angle), // hour harmonic 3
    Math.sin(4 * angle), // hour harmonic 4
    Math.cos(4 * angle), // hour harmonic 4
    cloud,
    temp / 30, // normalized temperature
    elevationProxy,
    isWeekend,
    laggedIrr / 5, // normalized lagged irradiance
    cloudTransmittance * elevationProxy, // nonlinear cloud x elevation interaction
    tempDerating, // panel temperature derating factor
    isNight,
    isMorning,
    isMidday,
    isPeak,
    isLateEvening,
    cloud * isPeak, // interaction: clouds worsen peak carbon
  ];
}

// ---------------------------------------------------------------------------
// Forecast context builder (pure, zero leakage)
// ---------------------------------------------------------------------------

// Build a forecast-time context provider from a preset's weatherForecast.
// CRITICAL: This function must NEVER read preset.solar or preset.carbon.
// It only reads preset.weatherForecast (day-ahead NWP-style forecast data)
// and preset.id. Unit tests verify this by passing a preset with
// solar: null and carbon: null and confirming identical output.
//
// Returns { contextProvider, initialLaggedIrradiance } where:
// - contextProvider(h) -> { cloudCover, temperature, isWeekend }
//   (NO laggedIrradiance: that comes from the model's own recursive predictions)
// - initialLaggedIrradiance: previous day's evening solar (last-known observation)
export function buildPresetForecastContext(preset) {
  const wf = preset.weatherForecast;
  if (!wf) {
    throw new Error('Preset missing weatherForecast: ' + (preset.id || 'unknown'));
  }
  const contextProvider = (h) => ({
    cloudCover: wf.cloudCover[h],
    temperature: wf.temperature[h],
    isWeekend: wf.isWeekend,
  });
  return {
    contextProvider,
    initialLaggedIrradiance: wf.prevDayEveningSolar,
  };
}

// ---------------------------------------------------------------------------
// Synthetic dataset generation (seeded, deterministic, realistic)
// ---------------------------------------------------------------------------

// Generate 60 days of synthetic hourly weather + solar + carbon data.
// Includes realistic nonlinearities: cloud transmittance (1 - 0.75*cloud^1.35),
// temperature panel derating, stochastic passing clouds, non-linear duck-curve
// peaker ramps, and forecast-vs-actual cloud uncertainty.
// Returns { train: {X, ySolar, yCarbon}, test: {...}, trainDays, testDays, allDays }
export function generateSyntheticDataset(seed = 12025) {
  const rng = mulberry32(seed);
  const days = [];

  for (let day = 0; day < 60; day++) {
    // Seasonal progression: day 0 = winter, day 59 = early spring
    const seasonPhase = (day / 60) * Math.PI * 0.5; // 0 to ~pi/2
    const baseTemp = 5 + 15 * Math.sin(seasonPhase); // 5C to 20C
    const isWeekend = day % 7 === 5 || day % 7 === 6;

    // "True" weather for the day (what actually happens)
    const trueCloudBase = 0.15 + 0.55 * rng();
    const tempNoise = (rng() - 0.5) * 6;

    // Forecast weather: NWP day-ahead prediction with realistic error.
    // Forecasts are smoothed, biased, and under-dispersed relative to actuals.
    const forecastCloudBias = (rng() - 0.5) * 0.2; // systematic NWP bias
    const forecastCloudBase = Math.max(0, Math.min(1, trueCloudBase + forecastCloudBias));
    const forecastTempBias = (rng() - 0.5) * 3; // NWP temperature bias

    const hours = [];
    let prevActualIrradiance = 0;

    for (let h = 0; h < HOURS; h++) {
      // Actual cloud cover with stochastic passing clouds (10% chance per hour)
      const passingCloud = rng() < 0.1 ? (rng() - 0.3) * 0.5 : 0;
      const actualCloud = Math.max(0, Math.min(1, trueCloudBase + (rng() - 0.5) * 0.25 + passingCloud));

      // Forecast cloud cover: smoother, with hour-level error that grows with lead time
      const leadGrowth = 1 + h * 0.015;
      const forecastCloud = Math.max(0, Math.min(1, forecastCloudBase + (rng() - 0.5) * 0.1 * leadGrowth));

      // Temperature: diurnal cycle + noise
      const diurnalTemp = 5 * Math.sin((2 * Math.PI * (h - 9)) / 24);
      const actualTemp = baseTemp + tempNoise + diurnalTemp + (rng() - 0.5) * 2;
      const forecastTemp = baseTemp + tempNoise * 0.6 + forecastTempBias + diurnalTemp + (rng() - 0.5) * 1.5;

      // Clear-sky irradiance proxy (0-5 kW for a 5 kW array)
      const elevation = Math.max(0, Math.sin((Math.PI * (h - 6)) / 12));
      const clearSkyKW = 5.0 * elevation;

      // Actual solar with realistic nonlinearities:
      // 1. Nonlinear cloud transmittance: (1 - 0.75 * cloud^1.35)
      // 2. Temperature panel derating above 25C
      // 3. Stochastic diurnal ramp noise proportional to elevation
      const cloudTransmittance = 1 - 0.75 * Math.pow(actualCloud, 1.35);
      const tempDerating = 1 - 0.004 * Math.max(0, actualTemp - 25);
      const rampNoise = (rng() - 0.5) * 0.2 * elevation;
      const actualSolarKW = Math.max(0, clearSkyKW * cloudTransmittance * tempDerating + rampNoise);

      // Grid carbon intensity: non-linear duck curve with peaker ramps.
      // Midday solar penetration suppresses carbon nonlinearly; evening
      // peaker ramp is superlinear (peaker plants come online fast).
      let carbonBase;
      if (h < 6) {
        carbonBase = 0.35;
      } else if (h < 10) {
        carbonBase = 0.40;
      } else if (h < 16) {
        // Midday: solar penetration suppresses grid carbon (nonlinear)
        const solarPenetration = Math.min(1, actualSolarKW / 5.0);
        carbonBase = 0.42 - 0.20 * Math.pow(solarPenetration, 0.7);
      } else if (h < 21) {
        // Evening peak: duck-curve ramp, superlinear peaker deployment
        const rampProgress = (h - 16) / 5; // 0 to 1 across 16-21
        carbonBase = 0.28 + 0.38 * Math.pow(rampProgress, 1.6);
      } else {
        carbonBase = 0.45;
      }
      // Cloud cover increases carbon (less renewable on grid) + noise
      const carbonKG = Math.max(0.05, carbonBase + actualCloud * 0.08 + (rng() - 0.5) * 0.04);

      // Features use FORECAST weather (available at prediction time).
      // laggedIrradiance uses ACTUAL previous hour (teacher forcing in training;
      // recursive model predictions at inference time).
      const context = {
        cloudCover: forecastCloud,
        temperature: forecastTemp,
        isWeekend,
        laggedIrradiance: prevActualIrradiance,
      };

      hours.push({
        hour: h,
        context, // forecast-available context (what the model sees)
        actualCloud,
        actualTemp,
        solarKW: actualSolarKW,
        carbonKG,
        features: buildFeatures(h, context),
      });

      prevActualIrradiance = actualSolarKW;
    }

    days.push({ day, isWeekend, hours });
  }

  // Split: 42 train days, 18 chronological held-out test days
  const trainDays = days.slice(0, 42);
  const testDays = days.slice(42, 60);

  function daysToXY(dayList) {
    const Xs = [];
    const ysSolar = [];
    const ysCarbon = [];
    for (const d of dayList) {
      for (const hr of d.hours) {
        Xs.push(hr.features);
        ysSolar.push(hr.solarKW);
        ysCarbon.push(hr.carbonKG);
      }
    }
    return { X: Xs, ySolar: ysSolar, yCarbon: ysCarbon };
  }

  return {
    train: daysToXY(trainDays),
    test: daysToXY(testDays),
    trainDays,
    testDays,
    allDays: days,
  };
}

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

export function computeMetrics(yTrue, yPred) {
  const n = yTrue.length;
  let mae = 0;
  let rmse = 0;
  let ssRes = 0;
  let ssTot = 0;
  const mean = yTrue.reduce((a, b) => a + b, 0) / n;

  for (let i = 0; i < n; i++) {
    const err = yTrue[i] - yPred[i];
    mae += Math.abs(err);
    rmse += err * err;
    ssRes += err * err;
    ssTot += (yTrue[i] - mean) * (yTrue[i] - mean);
  }

  mae /= n;
  rmse = Math.sqrt(rmse / n);
  const r2 = ssTot > 1e-12 ? 1 - ssRes / ssTot : 0;

  return { mae, rmse, r2 };
}

// Persistence baseline: predict hour h using hour h-1's actual value.
// initialValue is the last-known value before the series starts (e.g.,
// previous day's final hour). This ensures zero leakage on element 0:
// the model never sees yTrue[0] when predicting yTrue[0].
export function persistencePredict(yTrue, initialValue = 0) {
  const pred = [initialValue];
  for (let i = 1; i < yTrue.length; i++) {
    pred.push(yTrue[i - 1]);
  }
  return pred;
}

// ---------------------------------------------------------------------------
// Next-24h forecast from trained models (recursive rollout)
// ---------------------------------------------------------------------------

// Given trained models and a context provider, forecast next 24 hours
// using recursive rollout: laggedIrradiance at hour h comes ONLY from the
// model's own prediction at h-1 (never from actuals). At h=0, the initial
// lagged irradiance is the last-known observation (e.g., prevDayEveningSolar).
//
// contextProvider(hour) -> { cloudCover, temperature, isWeekend }
//   (must NOT include laggedIrradiance; it is always set recursively)
// initialLaggedIrradiance: last-known irradiance before hour 0 (default 0)
export function forecastNext24h(solarModel, carbonModel, contextProvider, initialLaggedIrradiance = 0) {
  const solarForecast = new Array(HOURS);
  const carbonForecast = new Array(HOURS);
  let prevIrr = initialLaggedIrradiance;

  for (let h = 0; h < HOURS; h++) {
    const ctx = contextProvider(h);
    // laggedIrradiance is ALWAYS the model's own previous prediction,
    // never actual data. This is the recursive deployment regime.
    const features = buildFeatures(h, { ...ctx, laggedIrradiance: prevIrr });
    solarForecast[h] = Math.max(0, solarModel.predictOne(features));
    carbonForecast[h] = Math.max(0, carbonModel.predictOne(features));
    prevIrr = solarForecast[h];
  }

  return { solarForecast, carbonForecast };
}

// ---------------------------------------------------------------------------
// Recursive held-out evaluation (matches deployment regime exactly)
// ---------------------------------------------------------------------------

// Evaluate trained models on held-out test days using recursive 24-hour
// rollout via forecastNext24h. For each test day, the context provider
// supplies only forecast-available weather (cloudCover, temperature,
// isWeekend). The initial lagged irradiance is the previous day's final
// actual solar value (last-known observation at forecast issue time).
//
// Returns { solar: metrics, carbon: metrics, solarPred, carbonPred,
//           solarTrue, carbonTrue, persistenceSolar, persistenceCarbon }
export function evaluateRecursiveHeldOut(solarModel, carbonModel, data) {
  const { testDays, allDays, trainDays } = data;

  const solarPred = [];
  const carbonPred = [];
  const solarTrue = [];
  const carbonTrue = [];

  // Initial lagged irradiance: last train day's final hour actual solar
  const lastTrainDay = trainDays[trainDays.length - 1];
  let prevDayFinalSolar = lastTrainDay.hours[HOURS - 1].solarKW;
  let prevDayFinalCarbon = lastTrainDay.hours[HOURS - 1].carbonKG;

  // Persistence baseline arrays (1-hour-ahead persistence, zero leakage)
  const persistenceSolarPred = [];
  const persistenceCarbonPred = [];

  for (const day of testDays) {
    const contextProvider = (h) => {
      const hr = day.hours[h];
      return {
        cloudCover: hr.context.cloudCover,
        temperature: hr.context.temperature,
        isWeekend: day.isWeekend,
      };
    };

    const fc = forecastNext24h(solarModel, carbonModel, contextProvider, prevDayFinalSolar);

    for (let h = 0; h < HOURS; h++) {
      solarPred.push(fc.solarForecast[h]);
      carbonPred.push(fc.carbonForecast[h]);
      solarTrue.push(day.hours[h].solarKW);
      carbonTrue.push(day.hours[h].carbonKG);

      // Persistence: predict current hour from previous hour's ACTUAL value.
      // At h=0, use previous day's final actual (zero leakage).
      persistenceSolarPred.push(h === 0 ? prevDayFinalSolar : day.hours[h - 1].solarKW);
      persistenceCarbonPred.push(h === 0 ? prevDayFinalCarbon : day.hours[h - 1].carbonKG);
    }

    // Update for next day: this day's final hour becomes the "previous day"
    prevDayFinalSolar = day.hours[HOURS - 1].solarKW;
    prevDayFinalCarbon = day.hours[HOURS - 1].carbonKG;
  }

  return {
    solar: computeMetrics(solarTrue, solarPred),
    carbon: computeMetrics(carbonTrue, carbonPred),
    persistenceSolar: computeMetrics(solarTrue, persistenceSolarPred),
    persistenceCarbon: computeMetrics(carbonTrue, persistenceCarbonPred),
    solarPred,
    carbonPred,
    solarTrue,
    carbonTrue,
  };
}

// ---------------------------------------------------------------------------
// Train both models and return full results
// ---------------------------------------------------------------------------

export function trainForecaster(seed = 12025, alpha = 0.5) {
  const data = generateSyntheticDataset(seed);

  // Solar model: trained on forecast-weather features -> actual solar targets
  const solarModel = new RidgeRegression(alpha);
  solarModel.fit(data.train.X, data.train.ySolar);

  // Carbon model: trained on forecast-weather features -> actual carbon targets
  const carbonModel = new RidgeRegression(alpha);
  carbonModel.fit(data.train.X, data.train.yCarbon);

  // Held-out evaluation using RECURSIVE 24h rollout (matches deployment).
  // This is NOT teacher-forced one-step-ahead; it is the exact regime
  // used at runtime when forecasting the next 24 hours.
  const recursive = evaluateRecursiveHeldOut(solarModel, carbonModel, data);

  return {
    solar: {
      model: solarModel,
      metrics: recursive.solar,
      persistenceMetrics: recursive.persistenceSolar,
      testPredictions: recursive.solarPred,
      testActuals: recursive.solarTrue,
    },
    carbon: {
      model: carbonModel,
      metrics: recursive.carbon,
      persistenceMetrics: recursive.persistenceCarbon,
      testPredictions: recursive.carbonPred,
      testActuals: recursive.carbonTrue,
    },
    data,
    alpha,
    seed,
    trainDays: 42,
    testDays: 18,
    evaluationMode: 'recursive-24h-rollout',
  };
}
