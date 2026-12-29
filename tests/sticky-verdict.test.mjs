// WattWindow test suite: verdict strip is static in normal flow (P1-3).
// The R2 independent review found the sticky verdict strip obscured 18/19
// filmed-path headings, schedule hours, and table headers at recorded scroll
// positions. The fix removes sticky positioning entirely: the strip sits in
// normal flow between the header and the main content and scrolls away with
// the page. These tests assert the strip is never sticky at any breakpoint,
// that syncHeaderHeight and the --header-h variable are gone, and that print
// styles remain unaffected.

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

describe('P1-3: verdict strip is static, never sticky (zero occlusion)', () => {
  const base = cssRuleBlock('\\.verdict-strip');

  test('base .verdict-strip rule exists', () => {
    assert.ok(base, '.verdict-strip base rule found in styles.css');
  });

  test('base rule does NOT use position: sticky', () => {
    assert.doesNotMatch(base, /position:\s*sticky/, 'verdict strip must not be sticky');
  });

  test('base rule does NOT use position: fixed', () => {
    assert.doesNotMatch(base, /position:\s*fixed/, 'verdict strip must not be fixed');
  });

  test('base rule has no top offset (not needed for static flow)', () => {
    assert.doesNotMatch(base, /top:/, 'no top offset on a static element');
  });

  test('base rule has no z-index (not needed for static flow)', () => {
    assert.doesNotMatch(base, /z-index:/, 'no z-index on a static element');
  });

  test('no --header-h variable reference remains anywhere in styles.css', () => {
    assert.doesNotMatch(CSS, /--header-h/, '--header-h variable fully removed');
  });

  test('mobile media block has no sticky/fixed override for .verdict-strip', () => {
    const media = cssMediaBlock('\n@media (max-width: 768px) {');
    assert.ok(media, '@media (max-width: 768px) block found');
    const re = /\.verdict-strip\s*\{([^}]*)\}/;
    const m = media.match(re);
    if (m) {
      assert.doesNotMatch(m[1], /position:\s*(sticky|fixed)/, 'mobile strip also not sticky/fixed');
      assert.doesNotMatch(m[1], /top:/, 'no top offset on mobile either');
    }
  });

  test('no other rule in styles.css makes .verdict-strip sticky or fixed', () => {
    // Scan every .verdict-strip rule in the file
    const re = /\.verdict-strip\s*\{([^}]*)\}/g;
    let m;
    while ((m = re.exec(CSS)) !== null) {
      assert.doesNotMatch(m[1], /position:\s*(sticky|fixed)/, `rule at index ${m.index} must not be sticky/fixed`);
    }
  });
});

describe('P1-3: syncHeaderHeight and --header-h removed from app.js', () => {
  test('syncHeaderHeight function no longer exists', () => {
    assert.doesNotMatch(APP, /function syncHeaderHeight\(\)/, 'syncHeaderHeight removed');
  });

  test('init() no longer calls syncHeaderHeight()', () => {
    const start = APP.indexOf('function init() {');
    const end = APP.indexOf('\n}\n', start);
    const body = APP.slice(start, end);
    assert.doesNotMatch(body, /syncHeaderHeight/, 'init() does not call syncHeaderHeight');
  });

  test('--header-h is never set as a CSS property', () => {
    assert.doesNotMatch(APP, /--header-h/, 'no --header-h references in app.js');
  });

  test('no ResizeObserver observes .app-header for height sync', () => {
    assert.doesNotMatch(APP, /ResizeObserver.*header/i, 'no header ResizeObserver');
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
