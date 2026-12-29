#!/usr/bin/env node
// WattWindow v10.1 print verification: Chromium CDP print-to-PDF check.
// Confirms the print shift card fits on STRICTLY 1 page in BOTH US Letter
// (8.5x11in) and A4 (210x297mm) across all 4 presets in BOTH light and dark
// themes (P2-1). Also verifies 0 console errors, 0px horizontal overflow at
// 320x700 / 390x844 / 1280x800, and offline reload under wattwindow-v16-static.
//
// Usage:
//   node scripts/print-verify.mjs
//
// Requires: python3 with playwright (chromium), pdfinfo (poppler).
// Temp PDFs are written to /tmp and deleted after checking.

import { execFileSync, spawn } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8931;
const BASE = 'http://127.0.0.1:' + PORT;
const DRIVER = join(ROOT, 'scripts', 'print-verify-driver.py');

let failures = 0;
let checks = 0;

function pass(msg) {
  checks++;
  console.log('ok: ' + msg);
}
function fail(msg) {
  failures++;
  console.error('FAIL: ' + msg);
}

function pdfPageCount(pdfPath) {
  try {
    const out = execFileSync('pdfinfo', [pdfPath], { encoding: 'utf8' });
    const m = out.match(/^Pages:\s+(\d+)/m);
    return m ? parseInt(m[1], 10) : -1;
  } catch (e) {
    return -1;
  }
}

async function main() {
  const server = spawn('python3', ['-m', 'http.server', String(PORT), '--bind', '127.0.0.1'], {
    cwd: ROOT,
    stdio: 'pipe',
  });
  await new Promise((r) => setTimeout(r, 1500));

  try {
    execFileSync('python3', ['-c', 'import playwright'], { stdio: 'pipe' });
  } catch (e) {
    console.error('python3 playwright not available');
    server.kill();
    process.exit(1);
  }

  let results;
  try {
    const out = execFileSync('python3', [DRIVER, BASE], { encoding: 'utf8', timeout: 180000 });
    const lines = out.trim().split('\n');
    results = JSON.parse(lines[lines.length - 1]);
  } catch (e) {
    fail('playwright driver failed: ' + (e.stderr?.toString() || e.message));
    server.kill();
    process.exit(1);
  }

  for (const entry of results.pdf) {
    const pages = pdfPageCount(entry.path);
    const label = entry.preset + '/' + entry.theme + '/' + entry.paper;
    if (pages === 1) {
      pass('PDF ' + label + ': Pages: 1');
    } else {
      fail('PDF ' + label + ': Pages: ' + pages + ' (expected 1)');
    }
    try { unlinkSync(entry.path); } catch {}
  }

  for (const entry of results.console) {
    const label = entry.preset + '/' + entry.theme;
    if (entry.errors.length === 0) {
      pass('console ' + label + ': 0 errors');
    } else {
      fail('console ' + label + ': ' + entry.errors.length + ' errors: ' + entry.errors.join('; '));
    }
  }

  for (const entry of results.overflow) {
    if (entry.overflowPx <= 0) {
      pass('overflow ' + entry.viewport + ': ' + entry.overflowPx + 'px');
    } else {
      fail('overflow ' + entry.viewport + ': ' + entry.overflowPx + 'px horizontal overflow');
    }
  }

  const cacheEntry = results.offline.find((e) => e.cacheNames);
  if (cacheEntry) {
    const hasCache = cacheEntry.cacheNames.includes('wattwindow-v16-static');
    if (hasCache) {
      pass('offline cache: wattwindow-v16-static present (' + cacheEntry.cacheNames.join(', ') + ')');
    } else {
      fail('offline cache: wattwindow-v16-static NOT found (got: ' + cacheEntry.cacheNames.join(', ') + ')');
    }
  }
  const reloadEntry = results.offline.find((e) => e.offlineReloadOk !== undefined);
  if (reloadEntry) {
    if (reloadEntry.offlineReloadOk) {
      pass('offline reload: OK (title: ' + reloadEntry.title + ')');
    } else {
      fail('offline reload: FAILED (' + reloadEntry.error + ')');
    }
  }

  server.kill();

  console.log('\n' + checks + ' checks passed, ' + failures + ' failures');
  process.exit(failures > 0 ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
