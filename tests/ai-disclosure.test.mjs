// WattWindow test suite: AI coding disclosure line in the visible footer.
// Asserts index.html contains the exact standardized disclosure string.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const HTML = readFileSync(join(ROOT, 'index.html'), 'utf8');

describe('AI coding disclosure footer', () => {
  test('index.html contains the exact AI disclosure line', () => {
    assert.ok(
      HTML.includes('AI coding tools wrote most of the code and tests.'),
      'index.html must contain "AI coding tools wrote most of the code and tests."'
    );
  });

  test('old disclosure variant is fully removed', () => {
    assert.ok(
      !HTML.includes('AI coding assistance disclosed per hackathon rules.'),
      'old variant "AI coding assistance disclosed per hackathon rules." must not appear'
    );
  });
});
