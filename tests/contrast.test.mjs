// WattWindow test suite: WCAG contrast ratios for all theme color pairs.
// Parses styles.css custom properties and verifies text (>= 4.5:1) and
// control border (>= 3.0:1) contrast in both light and dark themes.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSS = readFileSync(join(ROOT, 'styles.css'), 'utf8');

// ---------------------------------------------------------------------------
// WCAG contrast utilities
// ---------------------------------------------------------------------------

function hexToRgb(hex) {
  const h = hex.replace('#', '');
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function channelLuminance(c) {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

function relLuminance(hex) {
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channelLuminance(r) + 0.7152 * channelLuminance(g) + 0.0722 * channelLuminance(b);
}

function contrastRatio(hex1, hex2) {
  const l1 = relLuminance(hex1);
  const l2 = relLuminance(hex2);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

// ---------------------------------------------------------------------------
// CSS custom property extraction
// ---------------------------------------------------------------------------

function extractVars(block) {
  const vars = {};
  const re = /--([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g;
  let m;
  while ((m = re.exec(block)) !== null) {
    vars[m[1]] = m[2];
  }
  return vars;
}

// Extract :root block
const rootMatch = CSS.match(/:root\s*\{([^}]+)\}/);
assert.ok(rootMatch, ':root block found in styles.css');
const light = extractVars(rootMatch[1]);

// Extract [data-theme='dark'] block
const darkMatch = CSS.match(/\[data-theme='dark'\]\s*\{([^}]+)\}/);
assert.ok(darkMatch, "[data-theme='dark'] block found in styles.css");
const dark = extractVars(darkMatch[1]);

// ---------------------------------------------------------------------------
// Text contrast pairs (WCAG 1.4.3: >= 4.5:1)
// Each entry: [foreground var, background var, description]
// ---------------------------------------------------------------------------

const TEXT_PAIRS = [
  ['text', 'bg', 'body text on page background'],
  ['text', 'bg-elevated', 'body text on elevated surface'],
  ['text', 'bg-sunken', 'body text on sunken surface'],
  ['text-secondary', 'bg', 'secondary text on page background'],
  ['text-secondary', 'bg-elevated', 'secondary text on elevated surface'],
  ['text-secondary', 'bg-sunken', 'secondary text on sunken surface'],
  ['text-muted', 'bg', 'muted text on page background'],
  ['text-muted', 'bg-elevated', 'muted text on elevated surface'],
  ['text-muted', 'bg-sunken', 'muted text on sunken surface'],
  ['accent-text', 'accent', 'accent button text on accent background'],
  ['success', 'bg-elevated', 'success text on elevated surface'],
  ['success', 'bg-sunken', 'success text on sunken surface'],
  ['success', 'success-bg', 'success text on success badge background'],
  ['danger', 'bg-elevated', 'danger text on elevated surface'],
  ['danger', 'bg-sunken', 'danger text on sunken surface'],
  ['danger', 'danger-bg', 'danger text on danger badge background'],
  ['warning', 'warning-bg', 'warning border/text on warning background'],
  ['verdict-good', 'bg-elevated', 'verdict good text on elevated surface'],
  ['verdict-bad', 'bg-elevated', 'verdict bad text on elevated surface'],
  ['text-secondary', 'warning-bg', 'ml-disclaimer text on warning background'],
];

// ---------------------------------------------------------------------------
// Border contrast pairs (WCAG 1.4.11: >= 3.0:1)
// ---------------------------------------------------------------------------

const BORDER_PAIRS = [
  ['border', 'bg', 'border on page background'],
  ['border', 'bg-elevated', 'border on elevated surface'],
  ['border', 'bg-sunken', 'border on sunken surface'],
  ['border-strong', 'bg', 'strong border on page background'],
  ['border-strong', 'bg-elevated', 'strong border on elevated surface'],
  ['border-strong', 'bg-sunken', 'strong border on sunken surface'],
];

// ---------------------------------------------------------------------------
// Appliance block-fill text pairs (white/dark text on appliance colors)
// These colors are defined in presets.js and used as block-fill backgrounds.
// ---------------------------------------------------------------------------

const APPLIANCE_COLORS = {
  ev: '#3b82f6',
  dishwasher: '#8b5cf6',
  laundry: '#ec4899',
  pool_pump: '#06b6d4',
  water_heater: '#f59e0b',
};

const BLOCK_FILL_TEXT = '#020617';

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('CSS custom properties', () => {
  test('light theme defines all required variables', () => {
    const required = [
      'bg', 'bg-elevated', 'bg-sunken',
      'text', 'text-secondary', 'text-muted',
      'border', 'border-strong',
      'accent', 'accent-hover', 'accent-text',
      'success', 'success-bg',
      'warning', 'warning-bg',
      'danger', 'danger-bg',
      'verdict-good', 'verdict-bad',
    ];
    for (const name of required) {
      assert.ok(light[name], `light --${name} is defined`);
      assert.match(light[name], /^#[0-9a-fA-F]{6}$/, `light --${name} is a 6-digit hex color`);
    }
  });

  test('dark theme defines all required variables', () => {
    const required = [
      'bg', 'bg-elevated', 'bg-sunken',
      'text', 'text-secondary', 'text-muted',
      'border', 'border-strong',
      'accent', 'accent-hover', 'accent-text',
      'success', 'success-bg',
      'warning', 'warning-bg',
      'danger', 'danger-bg',
      'verdict-good', 'verdict-bad',
    ];
    for (const name of required) {
      assert.ok(dark[name], `dark --${name} is defined`);
      assert.match(dark[name], /^#[0-9a-fA-F]{6}$/, `dark --${name} is a 6-digit hex color`);
    }
  });
});

describe('light theme text contrast (WCAG 1.4.3, >= 4.5:1)', () => {
  for (const [fg, bg, desc] of TEXT_PAIRS) {
    test(`${desc}: --${fg} on --${bg}`, () => {
      const ratio = contrastRatio(light[fg], light[bg]);
      assert.ok(
        ratio >= 4.5,
        `--${fg} (${light[fg]}) on --${bg} (${light[bg]}) = ${ratio.toFixed(2)}:1, need >= 4.5:1`
      );
    });
  }
});

describe('dark theme text contrast (WCAG 1.4.3, >= 4.5:1)', () => {
  for (const [fg, bg, desc] of TEXT_PAIRS) {
    test(`${desc}: --${fg} on --${bg}`, () => {
      const ratio = contrastRatio(dark[fg], dark[bg]);
      assert.ok(
        ratio >= 4.5,
        `--${fg} (${dark[fg]}) on --${bg} (${dark[bg]}) = ${ratio.toFixed(2)}:1, need >= 4.5:1`
      );
    });
  }
});

describe('light theme border contrast (WCAG 1.4.11, >= 3.0:1)', () => {
  for (const [fg, bg, desc] of BORDER_PAIRS) {
    test(`${desc}: --${fg} on --${bg}`, () => {
      const ratio = contrastRatio(light[fg], light[bg]);
      assert.ok(
        ratio >= 3.0,
        `--${fg} (${light[fg]}) on --${bg} (${light[bg]}) = ${ratio.toFixed(2)}:1, need >= 3.0:1`
      );
    });
  }
});

describe('dark theme border contrast (WCAG 1.4.11, >= 3.0:1)', () => {
  for (const [fg, bg, desc] of BORDER_PAIRS) {
    test(`${desc}: --${fg} on --${bg}`, () => {
      const ratio = contrastRatio(dark[fg], dark[bg]);
      assert.ok(
        ratio >= 3.0,
        `--${fg} (${dark[fg]}) on --${bg} (${dark[bg]}) = ${ratio.toFixed(2)}:1, need >= 3.0:1`
      );
    });
  }
});

describe('accent hover state contrast', () => {
  test('light: accent-text on accent-hover >= 4.5:1', () => {
    const ratio = contrastRatio(light['accent-text'], light['accent-hover']);
    assert.ok(ratio >= 4.5, `accent-text on accent-hover = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });

  test('dark: accent-text on accent-hover >= 4.5:1', () => {
    const ratio = contrastRatio(dark['accent-text'], dark['accent-hover']);
    assert.ok(ratio >= 4.5, `accent-text on accent-hover = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });
});

describe('appliance block-fill text contrast (>= 4.5:1)', () => {
  for (const [id, color] of Object.entries(APPLIANCE_COLORS)) {
    test(`${id}: block-fill text ${BLOCK_FILL_TEXT} on ${color}`, () => {
      const ratio = contrastRatio(BLOCK_FILL_TEXT, color);
      assert.ok(
        ratio >= 4.5,
        `block-fill text ${BLOCK_FILL_TEXT} on ${id} ${color} = ${ratio.toFixed(2)}:1, need >= 4.5:1`
      );
    });
  }
});

describe('accent as text color on backgrounds (hash, links)', () => {
  test('light: accent on bg-sunken >= 4.5:1 (hash-value)', () => {
    const ratio = contrastRatio(light.accent, light['bg-sunken']);
    assert.ok(ratio >= 4.5, `accent on bg-sunken = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });

  test('light: accent on bg-elevated >= 4.5:1 (demo-step-counter)', () => {
    const ratio = contrastRatio(light.accent, light['bg-elevated']);
    assert.ok(ratio >= 4.5, `accent on bg-elevated = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });

  test('dark: accent on bg-sunken >= 4.5:1 (hash-value)', () => {
    const ratio = contrastRatio(dark.accent, dark['bg-sunken']);
    assert.ok(ratio >= 4.5, `accent on bg-sunken = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });

  test('dark: accent on bg-elevated >= 4.5:1 (demo-step-counter)', () => {
    const ratio = contrastRatio(dark.accent, dark['bg-elevated']);
    assert.ok(ratio >= 4.5, `accent on bg-elevated = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });

  test('dark: accent on bg >= 4.5:1 (footer hash)', () => {
    const ratio = contrastRatio(dark.accent, dark.bg);
    assert.ok(ratio >= 4.5, `accent on bg = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });

  test('light: accent on bg >= 4.5:1 (footer hash)', () => {
    const ratio = contrastRatio(light.accent, light.bg);
    assert.ok(ratio >= 4.5, `accent on bg = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });
});

describe('preset button hover state', () => {
  test('light: accent text on bg-elevated >= 4.5:1 (preset-btn:hover)', () => {
    const ratio = contrastRatio(light.accent, light['bg-elevated']);
    assert.ok(ratio >= 4.5, `accent on bg-elevated = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });

  test('dark: accent text on bg-elevated >= 4.5:1 (preset-btn:hover)', () => {
    const ratio = contrastRatio(dark.accent, dark['bg-elevated']);
    assert.ok(ratio >= 4.5, `accent on bg-elevated = ${ratio.toFixed(2)}:1, need >= 4.5:1`);
  });
});
