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
export function buildFeatures(hour, context) {
  const h = hour;
  const angle = (2 * Math.PI * h) / 24;
  const cloud = context.cloudCover !== undefined ? context.cloudCover : 0.3;
  const temp = context.temperature !== undefined ? context.temperature : 15;
  const isWeekend = context.isWeekend ? 1 : 0;
  const laggedIrr = context.laggedIrradiance !== undefined ? context.laggedIrradiance : 0;

  // Clear-sky elevation proxy: sinusoidal peaking at solar noon (hour 13)
  const elevationProxy = Math.max(0, Math.sin((Math.PI * (h - 6)) / 12));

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
    cloud * elevationProxy, // interaction: cloud dims solar elevation effect
    isNight,
    isMorning,
    isMidday,
    isPeak,
    isLateEvening,
    cloud * isPeak, // interaction: clouds worsen peak carbon
  ];
}

// ---------------------------------------------------------------------------
// Synthetic dataset generation (seeded, deterministic)
// ---------------------------------------------------------------------------

// Generate 60 days of synthetic hourly weather + solar + carbon data.
// Returns { train: {X_solar, y_solar, X_carbon, y_carbon}, test: {...}, days: [...] }
export function generateSyntheticDataset(seed = 12025) {
  const rng = mulberry32(seed);
  const days = [];

  for (let day = 0; day < 60; day++) {
    // Seasonal progression: day 0 = winter, day 59 = early spring
    const seasonPhase = (day / 60) * Math.PI * 0.5; // 0 to ~pi/2
    const baseTemp = 5 + 15 * Math.sin(seasonPhase); // 5C to 20C
    const isWeekend = day % 7 === 5 || day % 7 === 6;

    // Weather for the day
    const cloudBase = 0.2 + 0.5 * rng();
    const tempNoise = (rng() - 0.5) * 6;

    const hours = [];
    let prevIrradiance = 0;

    for (let h = 0; h < HOURS; h++) {
      const cloudCover = Math.max(0, Math.min(1, cloudBase + (rng() - 0.5) * 0.3));
      const temperature = baseTemp + tempNoise + 5 * Math.sin((2 * Math.PI * (h - 9)) / 24) + (rng() - 0.5) * 2;

      // Clear-sky irradiance proxy (0-5 kW for a 5 kW array)
      const elevation = Math.max(0, Math.sin((Math.PI * (h - 6)) / 12));
      const clearSkyKW = 5.0 * elevation;

      // Actual solar = clear sky * (1 - cloud cover) + noise
      const solarKW = Math.max(0, clearSkyKW * (1 - cloudCover * 0.85) + (rng() - 0.5) * 0.3);

      // Grid carbon intensity: higher at peak hours, lower midday (solar on grid)
      let carbonBase;
      if (h < 6) carbonBase = 0.35;
      else if (h < 10) carbonBase = 0.40;
      else if (h < 16) carbonBase = 0.25;
      else if (h < 21) carbonBase = 0.55;
      else carbonBase = 0.45;
      // Cloud cover increases carbon (less renewable on grid)
      const carbonKG = carbonBase + cloudCover * 0.1 + (rng() - 0.5) * 0.05;

      const context = {
        cloudCover,
        temperature,
        isWeekend,
        laggedIrradiance: prevIrradiance,
      };

      hours.push({
        hour: h,
        context,
        solarKW,
        carbonKG,
        features: buildFeatures(h, context),
      });

      prevIrradiance = solarKW;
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

// Persistence baseline: predict hour h using hour h-1's actual value
export function persistencePredict(yTrue) {
  const pred = [yTrue[0]]; // first hour: use itself (or 0)
  for (let i = 1; i < yTrue.length; i++) {
    pred.push(yTrue[i - 1]);
  }
  return pred;
}

// ---------------------------------------------------------------------------
// Train both models and return full results
// ---------------------------------------------------------------------------

export function trainForecaster(seed = 12025, alpha = 0.5) {
  const data = generateSyntheticDataset(seed);

  // Solar model
  const solarModel = new RidgeRegression(alpha);
  solarModel.fit(data.train.X, data.train.ySolar);
  const solarPredTest = solarModel.predict(data.test.X);
  const solarMetrics = computeMetrics(data.test.ySolar, solarPredTest);
  const solarPersistence = persistencePredict(data.test.ySolar);
  const solarPersistenceMetrics = computeMetrics(data.test.ySolar, solarPersistence);

  // Carbon model
  const carbonModel = new RidgeRegression(alpha);
  carbonModel.fit(data.train.X, data.train.yCarbon);
  const carbonPredTest = carbonModel.predict(data.test.X);
  const carbonMetrics = computeMetrics(data.test.yCarbon, carbonPredTest);
  const carbonPersistence = persistencePredict(data.test.yCarbon);
  const carbonPersistenceMetrics = computeMetrics(data.test.yCarbon, carbonPersistence);

  return {
    solar: {
      model: solarModel,
      metrics: solarMetrics,
      persistenceMetrics: solarPersistenceMetrics,
      testPredictions: solarPredTest,
      testActuals: data.test.ySolar,
    },
    carbon: {
      model: carbonModel,
      metrics: carbonMetrics,
      persistenceMetrics: carbonPersistenceMetrics,
      testPredictions: carbonPredTest,
      testActuals: data.test.yCarbon,
    },
    data,
    alpha,
    seed,
    trainDays: 42,
    testDays: 18,
  };
}

// ---------------------------------------------------------------------------
// Next-24h forecast from trained models
// ---------------------------------------------------------------------------

// Given trained models and a context provider, forecast next 24 hours.
// contextProvider(hour) -> { cloudCover, temperature, isWeekend, laggedIrradiance }
export function forecastNext24h(solarModel, carbonModel, contextProvider) {
  const solarForecast = new Array(HOURS);
  const carbonForecast = new Array(HOURS);
  let prevIrr = 0;

  for (let h = 0; h < HOURS; h++) {
    const ctx = contextProvider(h);
    const features = buildFeatures(h, { ...ctx, laggedIrradiance: prevIrr });
    solarForecast[h] = Math.max(0, solarModel.predictOne(features));
    carbonForecast[h] = Math.max(0, carbonModel.predictOne(features));
    prevIrr = solarForecast[h];
  }

  return { solarForecast, carbonForecast };
}
