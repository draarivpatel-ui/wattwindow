// WattWindow test suite: sticky verdict strip responsive rules.
// Regression tests for the R2 fresh-review findings P1-1 (sticky verdict
// strip hidden behind the sticky header on desktop) and P2-1 (sticky strip
// crowding the viewport on mobile). Verifies the header-offset CSS variable
// contract between styles.css and src/app.js, the mobile static override,
// and that print styles remain unaffected.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const CSS = readFileSync(join(ROOT, 'styles.css'), 'utf8');
const APP = readFileSync(join(ROOT, 'src/app.js'), 'utf8');

// Extract the block of the first rule matching `selector` (a regex source
// matched against a line start), starting the search at `fromIndex`.
// Returns the rule text including its braces, or null when absent.
function cssRuleBlock(selectorSource, fromIndex = 0) {
  const re = new RegExp('\\n' + selectorSource + '\\s*\\{', 'g');
  re.lastIndex = fromIndex;
  const m = re.exec(CSS);
  if (!m) return null;
  const open = CSS.indexOf('{', m.index);
  let depth = 0;
  for (let i = open; i < CSS.length; i++) {
    if (CSS[i] === '{') depth++;
    else if (CSS[i] === '}') {
      depth--;
      if (depth === 0) return CSS.slice(m.index + 1, i + 1);
    }
  }
  return null;
}

// Extract a full @media block (brace matched) starting at its header.
function cssMediaBlock(header) {
  const start = CSS.indexOf(header);
  if (start < 0) return null;
  const open = CSS.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < CSS.length; i++) {
    if (CSS[i] === '{') depth++;
    else if (CSS[i] === '}') {
      depth--;
      if (depth === 0) return CSS.slice(start, i + 1);
    }
  }
  return null;
}

describe('desktop sticky verdict strip clears the sticky header (P1-1)', () => {
  const base = cssRuleBlock('\\.verdict-strip');

  test('base .verdict-strip rule exists', () => {
    assert.ok(base, '.verdict-strip base rule found in styles.css');
  });

  test('base rule keeps position: sticky', () => {
    assert.match(base, /position:\s*sticky/);
  });

  test('base rule tops off at calc(var(--header-h, 80px) + 8px)', () => {
    assert.match(base, /top:\s*calc\(var\(--header-h,\s*80px\)\s*\+\s*8px\)/);
  });

  test('header-offset fallback default is 80px', () => {
    const m = base.match(/var\(--header-h,\s*(\d+)px\)/);
    assert.ok(m, '--header-h fallback present in top offset');
    assert.equal(m[1], '80', 'fallback default is 80px');
  });

  test('strip stays below the header in z-order (header 100, strip 50)', () => {
    const header = cssRuleBlock('\\.app-header');
    assert.ok(header, '.app-header rule found');
    assert.match(header, /z-index:\s*100/);
    assert.match(base, /z-index:\s*50/);
  });
});

describe('mobile verdict strip is static (P1-1 and P2-1)', () => {
  const media = cssMediaBlock('\n@media (max-width: 768px) {');

  test('max-width: 768px media block exists', () => {
    assert.ok(media, '@media (max-width: 768px) block found');
  });

  test('mobile .verdict-strip rule sets position: static', () => {
    assert.ok(media, 'media block present');
    const re = /\.verdict-strip\s*\{([^}]*)\}/;
    const m = media.match(re);
    assert.ok(m, '.verdict-strip rule inside the mobile media block');
    assert.match(m[1], /position:\s*static/, 'mobile strip is static, not sticky');
  });

  test('mobile block does not re-declare a sticky top offset', () => {
    const re = /\.verdict-strip\s*\{([^}]*)\}/;
    const m = media.match(re);
    assert.ok(m, '.verdict-strip rule inside the mobile media block');
    assert.doesNotMatch(m[1], /top:/, 'no top offset needed when static');
  });
});

describe('print styles unaffected', () => {
  const print = cssMediaBlock('\n@media print {');

  test('@media print block exists', () => {
    assert.ok(print, '@media print block found');
  });

  test('print still hides all body children except the print shift card', () => {
    assert.match(print, /body\s*>\s*\*:not\(\.print-shift-card\)\s*\{[^}]*display:\s*none\s*!important/);
  });

  test('print block never re-enables the verdict strip', () => {
    assert.doesNotMatch(print, /\.verdict-strip/, 'no .verdict-strip rule in print block');
  });
});

describe('src/app.js measures the header into --header-h', () => {
  test('syncHeaderHeight function exists', () => {
    assert.match(APP, /function syncHeaderHeight\(\)/);
  });

  test('init() calls syncHeaderHeight()', () => {
    const start = APP.indexOf('function init() {');
    const end = APP.indexOf('\n}\n', start);
    const body = APP.slice(start, end);
    assert.match(body, /syncHeaderHeight\(\);/);
  });

  test('measures the .app-header element', () => {
    assert.match(APP, /querySelector\('\.app-header'\)/);
  });

  test('sets --header-h from the ceiled header height in px', () => {
    assert.match(APP, /Math\.ceil\(header\.getBoundingClientRect\(\)\.height\)/);
    assert.match(APP, /setProperty\('--header-h',\s*`\$\{height\}px`\)/);
  });

  test('re-measures via ResizeObserver with a resize listener', () => {
    assert.match(APP, /new ResizeObserver\(apply\)\.observe\(header\)/);
    assert.match(APP, /addEventListener\('resize', apply\)/);
  });

  test('applies the measurement immediately on init', () => {
    const start = APP.indexOf('function syncHeaderHeight() {');
    const end = APP.indexOf('\n}\n', start);
    const body = APP.slice(start, end);
    assert.match(body, /apply\(\);/, 'apply() runs synchronously at setup');
  });
});
