#!/usr/bin/env node
// WattWindow static check script.
// Verifies: syntax, zero external URLs, zero Math.random(), zero /Users/ paths,
// zero em/en dashes in docs/UI, 0-byte .nojekyll, MIT LICENSE, ES module resolution.

import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, extname, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let errors = 0;
let checks = 0;

function fail(msg) {
  console.error('FAIL: ' + msg);
  errors++;
}
function pass(msg) {
  checks++;
  console.log('ok: ' + msg);
}

function walk(dir, exts) {
  const out = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === 'node_modules' || entry === '.git') continue;
      out.push(...walk(full, exts));
    } else if (exts.includes(extname(entry))) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 1. node --check on every JS/MJS file
// ---------------------------------------------------------------------------
console.log('\n== Syntax check (node --check) ==');
const jsFiles = [
  ...walk(join(ROOT, 'src'), ['.js', '.mjs']),
  ...walk(join(ROOT, 'tests'), ['.js', '.mjs']),
  ...walk(join(ROOT, 'scripts'), ['.js', '.mjs']),
  join(ROOT, 'sw.js'),
  join(ROOT, 'share.js'),
  join(ROOT, 'print-card.js'),
].filter((f) => existsSync(f));

for (const f of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', f], { stdio: 'pipe' });
    pass(`syntax: ${relative(ROOT, f)}`);
  } catch (e) {
    fail(`syntax error in ${relative(ROOT, f)}: ${e.stderr?.toString() || e.message}`);
  }
}

// ---------------------------------------------------------------------------
// 2. Zero external runtime URLs in runtime assets
// ---------------------------------------------------------------------------
console.log('\n== External URL scan ==');
const runtimeFiles = [
  ...walk(join(ROOT, 'src'), ['.js', '.css', '.html']),
  join(ROOT, 'index.html'),
  join(ROOT, 'styles.css'),
  join(ROOT, 'sw.js'),
  join(ROOT, 'share.js'),
  join(ROOT, 'print-card.js'),
  join(ROOT, 'manifest.webmanifest'),
].filter((f) => existsSync(f));

const urlPattern = /https?:\/\/(?!www\.w3\.org\/2000\/svg)/g;
// w3.org SVG namespace is not a network fetch, it is an XML namespace identifier.
// We allow it but flag everything else.

for (const f of runtimeFiles) {
  const content = readFileSync(f, 'utf8');
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Allow SVG namespace and comments referencing spec URLs
    const cleaned = line
      .replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '')
      .replace(/https?:\/\/12-days-of-ai\.devpost\.com/g, '') // spec reference in comments
      .replace(/https?:\/\/github\.com\/draarivpatel-ui/g, ''); // repo link in docs
    const matches = cleaned.match(urlPattern);
    if (matches) {
      fail(`external URL in ${relative(ROOT, f)}:${i + 1}: ${matches.join(', ')}`);
    }
  }
  pass(`no external URLs: ${relative(ROOT, f)}`);
}

// ---------------------------------------------------------------------------
// 3. Zero Math.random()
// ---------------------------------------------------------------------------
console.log('\n== Math.random() scan ==');
for (const f of jsFiles) {
  const content = readFileSync(f, 'utf8');
  // Allow the string "Math.random()" inside check script itself and in comments describing the ban
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes('Math.random()') || line.includes('Math.random(')) {
      // Skip if it is a comment describing the prohibition
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue;
      // Skip the check script itself
      if (f.endsWith('check.mjs')) continue;
      // Skip test files that assert its absence
      if (f.includes(`${join('tests', '')}`) && trimmed.includes('Math.random')) continue;
      fail(`Math.random() found in ${relative(ROOT, f)}:${i + 1}`);
    }
  }
}
pass('no Math.random() in runtime code');

// ---------------------------------------------------------------------------
// 4. Zero /Users/ paths (excluding check script itself)
// ---------------------------------------------------------------------------
console.log('\n== Absolute path scan ==');
const allFiles = [
  ...walk(ROOT, ['.js', '.mjs', '.css', '.html', '.md', '.json', '.webmanifest']),
].filter((f) => !f.endsWith('check.mjs') && !f.includes('.git'));

for (const f of allFiles) {
  const content = readFileSync(f, 'utf8');
  if (content.includes('/Users/')) {
    fail(`/Users/ path found in ${relative(ROOT, f)}`);
  }
}
pass('no /Users/ paths in project files');

// ---------------------------------------------------------------------------
// 5. Zero em-dashes or en-dashes in docs, UI, tests, styles, sw, manifest
// ---------------------------------------------------------------------------
console.log('\n== Dash scan (em dash / en dash) ==');
const docFiles = [
  join(ROOT, 'README.md'),
  join(ROOT, 'DEVPOST_SUBMISSION_PACK.md'),
  join(ROOT, 'index.html'),
  join(ROOT, 'styles.css'),
  join(ROOT, 'sw.js'),
  join(ROOT, 'share.js'),
  join(ROOT, 'print-card.js'),
  ...walk(join(ROOT, 'src'), ['.js']),
  ...walk(join(ROOT, 'tests'), ['.js', '.mjs']),
].filter((f) => existsSync(f));
// Add manifest* files (e.g. manifest.webmanifest)
for (const entry of readdirSync(ROOT)) {
  if (entry.startsWith('manifest')) docFiles.push(join(ROOT, entry));
}

for (const f of docFiles) {
  const content = readFileSync(f, 'utf8');
  if (content.includes('\u2014')) fail(`em dash (U+2014) in ${relative(ROOT, f)}`);
  if (content.includes('\u2013')) fail(`en dash (U+2013) in ${relative(ROOT, f)}`);
}
pass('no em/en dashes in docs, UI, tests, styles, sw, manifest');

// ---------------------------------------------------------------------------
// 6. 0-byte .nojekyll
// ---------------------------------------------------------------------------
console.log('\n== .nojekyll check ==');
const nojekyll = join(ROOT, '.nojekyll');
if (!existsSync(nojekyll)) {
  fail('.nojekyll missing');
} else {
  const stat = statSync(nojekyll);
  if (stat.size !== 0) fail(`.nojekyll is ${stat.size} bytes, expected 0`);
  else pass('.nojekyll is 0 bytes');
}

// ---------------------------------------------------------------------------
// 7. MIT LICENSE
// ---------------------------------------------------------------------------
console.log('\n== LICENSE check ==');
const licensePath = join(ROOT, 'LICENSE');
if (!existsSync(licensePath)) {
  fail('LICENSE missing');
} else {
  const content = readFileSync(licensePath, 'utf8');
  if (!content.includes('MIT License')) fail('LICENSE does not contain "MIT License"');
  else if (!content.includes('Permission is hereby granted')) fail('LICENSE missing MIT permission grant');
  else pass('LICENSE is MIT');
}

// ---------------------------------------------------------------------------
// 8. ES module named-import export resolution
// ---------------------------------------------------------------------------
console.log('\n== ES module import/export resolution ==');
const srcFiles = [
  ...walk(join(ROOT, 'src'), ['.js']),
  join(ROOT, 'share.js'),
  join(ROOT, 'print-card.js'),
].filter((f) => existsSync(f));

// Build export map per file
const exportMap = new Map();
for (const f of srcFiles) {
  const content = readFileSync(f, 'utf8');
  const exports = new Set();
  // Match: export function name, export const name, export class name, export { a, b }
  for (const m of content.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
    exports.add(m[1]);
  }
  for (const m of content.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const name = part.trim().split(/\s+as\s+/).pop().trim();
      if (name) exports.add(name);
    }
  }
  exportMap.set(f, exports);
}

for (const f of srcFiles) {
  const content = readFileSync(f, 'utf8');
  for (const m of content.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
    const names = m[1].split(',').map((s) => s.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
    const importPath = m[2];
    if (!importPath.startsWith('.')) continue; // skip node: imports etc.
    const resolved = join(dirname(f), importPath);
    const targetExports = exportMap.get(resolved);
    if (!targetExports) {
      fail(`cannot resolve module ${importPath} from ${relative(ROOT, f)}`);
      continue;
    }
    for (const name of names) {
      if (!targetExports.has(name)) {
        fail(`${relative(ROOT, f)} imports '${name}' from ${importPath} but it is not exported`);
      }
    }
  }
}
pass('all named imports resolve to exports');

// ---------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------
console.log(`\n${checks} checks passed, ${errors} errors`);
if (errors > 0) {
  process.exit(1);
}
console.log('All checks passed.');
