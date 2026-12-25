// WattWindow scenario presets and seeded demo dataset.
// All data is deterministic: seeded PRNG (mulberry32), zero Math.random().

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Generate a deterministic day-ahead NWP-style weather forecast for a preset.
// The forecast is an independent seeded draw with realistic error characteristics:
// smoothed diurnal cycle, systematic bias, and hour-level noise. It is NOT
// inverted from the preset's realized solar or carbon arrays. The gap between
// forecast weather and realized actuals is the honest forecast uncertainty.
function generateWeatherForecast(seed, opts) {
  const rng = mulberry32(seed);
  const { baseCloudMin, baseCloudMax, baseTempC, tempSwingC, cloudBias, isWeekend } = opts;

  const cloudCover = new Array(24);
  const temperature = new Array(24);

  // Day-level forecast: base cloud cover with NWP-style smoothing
  const dayCloudBase = baseCloudMin + (baseCloudMax - baseCloudMin) * rng();
  const dayTempBase = baseTempC + (rng() - 0.5) * 4;

  // NWP models smooth short-term fluctuations; forecast error grows with lead time
  for (let h = 0; h < 24; h++) {
    const leadHours = h; // forecast issued at hour 0 for the coming day
    const errorGrowth = 1 + leadHours * 0.02; // error grows through the day

    // Forecast cloud: smoothed diurnal + bias + growing noise
    const diurnalCloud = 0.08 * Math.sin((2 * Math.PI * (h - 14)) / 24);
    const cloudNoise = (rng() - 0.5) * 0.12 * errorGrowth;
    cloudCover[h] = Math.max(0, Math.min(1, dayCloudBase + cloudBias + diurnalCloud + cloudNoise));

    // Forecast temperature: diurnal cycle + noise (NWP tends to under-disperse)
    const diurnalTemp = tempSwingC * Math.sin((2 * Math.PI * (h - 9)) / 24);
    const tempNoise = (rng() - 0.5) * 2.5 * errorGrowth;
    temperature[h] = dayTempBase + diurnalTemp + tempNoise;
  }

  // Previous day evening solar (hours 17-20 average) as seen at forecast time.
  // This is last-known observed data, available to any forecaster at issue time.
  const prevDayEveningSolar = Math.max(0, 0.3 + rng() * 0.8);

  return Object.freeze({
    cloudCover: Object.freeze(cloudCover),
    temperature: Object.freeze(temperature),
    isWeekend,
    prevDayEveningSolar,
  });
}

export const HOURS = 24;

export const BATTERY = Object.freeze({
  capacityKWh: 10,
  maxChargeKW: 5,
  maxDischargeKW: 5,
  roundTripEfficiency: 0.9,
  etaC: Math.sqrt(0.9),
  etaD: Math.sqrt(0.9),
  initialSocPct: 50,
});

export const APPLIANCES = Object.freeze([
  Object.freeze({
    id: 'ev',
    name: 'EV Charger',
    type: 'splittable',
    maxKW: 7.2,
    energyKWh: 40,
    deadlineHour: 7,
    windows: [[17, 31]], // half-open [17, 31): hours 17..23 and 0..6 (hour 7 excluded)
    baselineStart: 18,
    color: '#3b82f6',
  }),
  Object.freeze({
    id: 'dishwasher',
    name: 'Dishwasher',
    type: 'block',
    powerKW: 1.5,
    durationHours: 1,
    windows: [[18, 24]],
    baselineStart: 19,
    color: '#8b5cf6',
  }),
  Object.freeze({
    id: 'laundry',
    name: 'Laundry',
    type: 'block',
    powerKW: 1.0,
    durationHours: 2,
    windows: [[8, 20]],
    baselineStart: 17,
    color: '#ec4899',
  }),
  Object.freeze({
    id: 'pool_pump',
    name: 'Pool Pump',
    type: 'block',
    powerKW: 1.0,
    durationHours: 6,
    windows: [[9, 17]],
    baselineStart: 11,
    color: '#06b6d4',
  }),
  Object.freeze({
    id: 'water_heater',
    name: 'Water Heater',
    type: 'block',
    powerKW: 4.0,
    durationHours: 3,
    windows: [
      [0, 6],
      [10, 15],
    ],
    baselineStart: 17,
    color: '#f59e0b',
  }),
]);

export const BASE_LOAD_KW = 0.4;

// Hour index helper: hour 24..31 maps to 0..7 (next day wrap for EV window).
export function hourIndex(h) {
  return ((h % 24) + 24) % 24;
}

function winterWeekdayTariff() {
  const t = new Array(24);
  for (let h = 0; h < 24; h++) {
    if (h < 6) t[h] = 0.08;
    else if (h < 16) t[h] = 0.14;
    else if (h < 21) t[h] = 0.32;
    else t[h] = 0.14;
  }
  return t;
}

function summerPeakTariff() {
  const t = new Array(24);
  for (let h = 0; h < 24; h++) {
    if (h < 6) t[h] = 0.07;
    else if (h < 14) t[h] = 0.12;
    else if (h < 21) t[h] = 0.38;
    else t[h] = 0.12;
  }
  return t;
}

function cloudyDayTariff() {
  const t = new Array(24);
  for (let h = 0; h < 24; h++) {
    if (h < 6) t[h] = 0.08;
    else if (h < 16) t[h] = 0.15;
    else if (h < 21) t[h] = 0.30;
    else t[h] = 0.15;
  }
  return t;
}

function winterSolar() {
  // Clear winter day, 5 kW array
  return [0, 0, 0, 0, 0, 0, 0, 0, 0.4, 1.2, 2.2, 3.0, 3.4, 3.2, 2.6, 1.6, 0.7, 0, 0, 0, 0, 0, 0, 0];
}

function summerSolar() {
  return [0, 0, 0, 0, 0, 0, 0.1, 0.5, 1.4, 2.6, 3.8, 4.6, 5.0, 4.8, 4.2, 3.2, 2.0, 0.9, 0.2, 0, 0, 0, 0, 0];
}

function cloudySolar() {
  return [0, 0, 0, 0, 0, 0, 0, 0, 0.1, 0.3, 0.6, 0.9, 1.1, 1.0, 0.8, 0.5, 0.2, 0, 0, 0, 0, 0, 0, 0];
}

function roadTripSolar() {
  return [0, 0, 0, 0, 0, 0, 0, 0, 0.3, 1.0, 2.0, 2.8, 3.2, 3.0, 2.4, 1.4, 0.6, 0, 0, 0, 0, 0, 0, 0];
}

function baseCarbon() {
  const c = new Array(24);
  for (let h = 0; h < 24; h++) {
    if (h < 6) c[h] = 0.35;
    else if (h < 10) c[h] = 0.4;
    else if (h < 16) c[h] = 0.25;
    else if (h < 21) c[h] = 0.55;
    else c[h] = 0.45;
  }
  return c;
}

function summerCarbon() {
  const c = new Array(24);
  for (let h = 0; h < 24; h++) {
    if (h < 6) c[h] = 0.32;
    else if (h < 10) c[h] = 0.38;
    else if (h < 16) c[h] = 0.22;
    else if (h < 21) c[h] = 0.62;
    else c[h] = 0.42;
  }
  return c;
}

function cloudyCarbon() {
  const c = new Array(24);
  for (let h = 0; h < 24; h++) {
    if (h < 6) c[h] = 0.38;
    else if (h < 10) c[h] = 0.44;
    else if (h < 16) c[h] = 0.35;
    else if (h < 21) c[h] = 0.58;
    else c[h] = 0.48;
  }
  return c;
}

export const PRESETS = Object.freeze({
  winter_weekday: Object.freeze({
    id: 'winter_weekday',
    name: 'Winter Peak Weekday',
    description: 'Clear cold day, standard time-of-use tariff, typical winter evening peak.',
    tariff: Object.freeze(winterWeekdayTariff()),
    feedIn: 0.04,
    solar: Object.freeze(winterSolar()),
    carbon: Object.freeze(baseCarbon()),
    evTargetKWh: 40,
    seed: 12025,
    weatherForecast: generateWeatherForecast(12025 + 101, {
      baseCloudMin: 0.05,
      baseCloudMax: 0.35,
      baseTempC: 4,
      tempSwingC: 6,
      cloudBias: 0.08,
      isWeekend: false,
    }),
  }),
  summer_heatwave: Object.freeze({
    id: 'summer_heatwave',
    name: 'Summer Heatwave Peak',
    description: 'High AC demand, strong solar, extreme evening peak pricing.',
    tariff: Object.freeze(summerPeakTariff()),
    feedIn: 0.05,
    solar: Object.freeze(summerSolar()),
    carbon: Object.freeze(summerCarbon()),
    evTargetKWh: 40,
    seed: 7007,
    weatherForecast: generateWeatherForecast(7007 + 101, {
      baseCloudMin: 0.0,
      baseCloudMax: 0.2,
      baseTempC: 34,
      tempSwingC: 8,
      cloudBias: -0.05,
      isWeekend: false,
    }),
  }),
  ev_road_trip: Object.freeze({
    id: 'ev_road_trip',
    name: 'EV Road-Trip Night',
    description: 'EV needs 56 kWh by 07:00 after a long day of driving.',
    tariff: Object.freeze(winterWeekdayTariff()),
    feedIn: 0.04,
    solar: Object.freeze(roadTripSolar()),
    carbon: Object.freeze(baseCarbon()),
    evTargetKWh: 56,
    seed: 4242,
    weatherForecast: generateWeatherForecast(4242 + 101, {
      baseCloudMin: 0.1,
      baseCloudMax: 0.4,
      baseTempC: 8,
      tempSwingC: 5,
      cloudBias: 0.12,
      isWeekend: true,
    }),
  }),
  cloudy_low_solar: Object.freeze({
    id: 'cloudy_low_solar',
    name: 'Cloudy Low-Solar Day',
    description: 'Overcast skies, minimal solar, grid relies on peaker plants at peak.',
    tariff: Object.freeze(cloudyDayTariff()),
    feedIn: 0.03,
    solar: Object.freeze(cloudySolar()),
    carbon: Object.freeze(cloudyCarbon()),
    evTargetKWh: 40,
    seed: 9999,
    weatherForecast: generateWeatherForecast(9999 + 101, {
      baseCloudMin: 0.55,
      baseCloudMax: 0.9,
      baseTempC: 12,
      tempSwingC: 4,
      cloudBias: -0.1,
      isWeekend: false,
    }),
  }),
});

export const PRESET_ORDER = Object.freeze(['winter_weekday', 'summer_heatwave', 'ev_road_trip', 'cloudy_low_solar']);

export const DEFAULT_PRESET = 'winter_weekday';

export function getPreset(id) {
  const p = PRESETS[id];
  if (!p) throw new Error('Unknown preset: ' + id);
  return p;
}

// Build a full dataset object for the optimizer from a preset + user overrides.
export function buildDataset(presetId, overrides = {}) {
  const preset = getPreset(presetId);
  return {
    presetId: preset.id,
    presetName: preset.name,
    tariff: overrides.tariff ? [...overrides.tariff] : [...preset.tariff],
    feedIn: overrides.feedIn !== undefined ? overrides.feedIn : preset.feedIn,
    solar: overrides.solar ? [...overrides.solar] : [...preset.solar],
    carbon: overrides.carbon ? [...overrides.carbon] : [...preset.carbon],
    evTargetKWh: overrides.evTargetKWh !== undefined ? overrides.evTargetKWh : preset.evTargetKWh,
    lambda: overrides.lambda !== undefined ? overrides.lambda : 0,
    battery: { ...BATTERY },
    appliances: APPLIANCES.map((a) => ({ ...a, windows: a.windows.map((w) => [...w]) })),
    baseLoadKW: BASE_LOAD_KW,
    seed: preset.seed,
  };
}
