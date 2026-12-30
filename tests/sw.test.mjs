// WattWindow test suite: service worker contract and touch-target hygiene.
// Static checks assert the sw.js source contract (v20 cache name, zero
// origin-wide caches.match, ignoreSearch on every match, waitUntil in all
// three handlers). Behavioral checks run sw.js inside a node:vm sandbox
// against a mock ServiceWorker environment that enforces synchronous
// waitUntil/respondWith registration the way real browsers do and
// deliberately omits origin-wide caches.match so any unscoped read throws.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SW_SRC = readFileSync(join(ROOT, 'sw.js'), 'utf8');
const CSS = readFileSync(join(ROOT, 'styles.css'), 'utf8');

const ORIGIN = 'https://wattwindow.test';

// Comment-stripped source for static scans so prose in comments cannot
// false-positive the pattern checks. sw.js holds no protocol URLs in strings.
const SW_CODE = SW_SRC.replace(/\/\/[^\n]*/g, '');

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ---------------------------------------------------------------------------
// Static contract on the sw.js source
// ---------------------------------------------------------------------------

describe('sw.js static contract', () => {
  test('cache name is wattwindow-v20-static', () => {
    assert.ok(SW_CODE.includes("const CACHE_PREFIX = 'wattwindow-'"), 'scoped wattwindow- prefix kept');
    assert.ok(SW_CODE.includes("'v20-static'"), 'cache suffix bumped to v20-static');
    assert.ok(!SW_CODE.includes('v19-static'), 'old v19 cache name fully removed');
    assert.ok(!SW_CODE.includes('v18-static'), 'old v18 cache name fully removed');
    assert.ok(!SW_CODE.includes('v16-static'), 'old v16 cache name fully removed');
    assert.ok(!SW_CODE.includes('v15-static'), 'old v15 cache name fully removed');
    assert.ok(!SW_CODE.includes('v14-static'), 'old v14 cache name fully removed');
    assert.ok(!SW_CODE.includes('v13-static'), 'old v13 cache name fully removed');
    assert.ok(!SW_CODE.includes('v12-static'), 'old v12 cache name fully removed');
    assert.ok(!SW_CODE.includes('v10-static'), 'old v10 cache name fully removed');
    assert.ok(!SW_CODE.includes('v9-static'), 'old v9 cache name fully removed');
    assert.ok(!SW_CODE.includes('v8-static'), 'old v8 cache name fully removed');
    assert.ok(!SW_CODE.includes('v7-static'), 'old v7 cache name fully removed');
    assert.ok(!SW_CODE.includes('v6-static'), 'old v6 cache name fully removed');
    assert.ok(!SW_CODE.includes('v5-static'), 'old v5 cache name fully removed');
    assert.ok(!SW_CODE.includes('v4-static'), 'old v4 cache name fully removed');
  });

  test('zero origin-wide caches.match() calls', () => {
    assert.ok(!/caches\.match\(/.test(SW_CODE), 'no caches.match( anywhere; all reads scoped via caches.open');
  });

  test('every cache.match() call passes ignoreSearch: true', () => {
    const calls = [...SW_CODE.matchAll(/cache\.match\(([^)]*)\)/g)].map((m) => m[1]);
    assert.ok(calls.length >= 2, 'expected at least the request match and the offline fallback match');
    for (const args of calls) {
      assert.ok(args.includes('ignoreSearch: true'), `cache.match(${args}) missing ignoreSearch: true`);
    }
  });

  test('event.waitUntil registered in install, activate, and fetch handlers', () => {
    const count = (SW_CODE.match(/event\.waitUntil\(/g) || []).length;
    assert.equal(count, 3, 'install, activate, and fetch must each register event.waitUntil');
  });
});

// ---------------------------------------------------------------------------
// Mock ServiceWorker environment
// ---------------------------------------------------------------------------

function createHarness(options = {}) {
  const listeners = {};
  const calls = {
    open: [],
    match: [],
    put: [],
    addAll: [],
    delete: [],
    keys: 0,
    fetch: [],
    skipWaiting: 0,
    claim: 0,
    waitUntil: [],
    respondWith: [],
    waitUntilLate: 0,
    respondWithLate: 0,
  };
  const store = new Map(options.store || []);
  let dispatching = false;

  const cache = {
    match: (request, opts) => {
      const key = typeof request === 'string' ? request : request.url;
      calls.match.push({ key, options: opts });
      return Promise.resolve(store.get(key));
    },
    put: (request, response) => {
      const key = typeof request === 'string' ? request : request.url;
      calls.put.push({ key, response });
      if (options.putImpl) return options.putImpl(key, response);
      store.set(key, response);
      return Promise.resolve();
    },
    addAll: (assets) => {
      calls.addAll.push([...assets]);
      if (options.addAllImpl) return options.addAllImpl(assets);
      for (const a of assets) store.set(a, { preCached: a });
      return Promise.resolve();
    },
  };

  const sandbox = {
    self: {
      addEventListener: (type, fn) => {
        listeners[type] = fn;
      },
      skipWaiting: () => {
        calls.skipWaiting++;
        return Promise.resolve();
      },
      clients: {
        claim: () => {
          calls.claim++;
          return Promise.resolve();
        },
      },
    },
    caches: {
      open: (name) => {
        calls.open.push(name);
        return Promise.resolve(cache);
      },
      keys: () => {
        calls.keys++;
        return Promise.resolve(options.cacheNames || []);
      },
      delete: (name) => {
        calls.delete.push(name);
        return options.deleteImpl ? options.deleteImpl(name) : Promise.resolve(true);
      },
      // Deliberately no match(): an origin-wide caches.match() would throw.
    },
    fetch: (request) => {
      calls.fetch.push(typeof request === 'string' ? request : request.url);
      return options.fetchImpl
        ? options.fetchImpl(request)
        : Promise.reject(new Error('offline'));
    },
    location: { origin: ORIGIN },
    URL,
    Response: { error: () => ({ type: 'error' }) },
    Promise,
    console,
  };
  vm.createContext(sandbox);
  vm.runInContext(SW_SRC, sandbox, { filename: 'sw.js' });

  function makeEvent(request) {
    const event = { request };
    event.waitUntil = (p) => {
      if (!dispatching) {
        calls.waitUntilLate++;
        throw new Error('InvalidStateError: waitUntil called after dispatch');
      }
      calls.waitUntil.push(p);
    };
    event.respondWith = (p) => {
      if (!dispatching) {
        calls.respondWithLate++;
        throw new Error('InvalidStateError: respondWith called after dispatch');
      }
      calls.respondWith.push(p);
    };
    return event;
  }

  function dispatch(type, event) {
    dispatching = true;
    try {
      listeners[type](event);
    } finally {
      dispatching = false;
    }
    return event;
  }

  return { calls, store, makeEvent, dispatch };
}

// ---------------------------------------------------------------------------
// Behavioral contract
// ---------------------------------------------------------------------------

describe('sw.js behavioral contract (mock SW environment)', () => {
  test('install pre-caches static assets with skipWaiting inside waitUntil', async () => {
    const addAllDeferred = deferred();
    const h = createHarness({ addAllImpl: () => addAllDeferred.promise });
    const event = h.makeEvent({});
    h.dispatch('install', event);

    assert.equal(h.calls.waitUntil.length, 1, 'waitUntil registered synchronously during install dispatch');
    assert.equal(h.calls.waitUntilLate, 0, 'no late waitUntil registration');
    assert.deepEqual(h.calls.open, ['wattwindow-v20-static']);

    await tick();
    assert.equal(h.calls.addAll.length, 1, 'static assets pre-cached on install');
    assert.ok(h.calls.addAll[0].includes('./index.html'));
    assert.ok(h.calls.addAll[0].includes('./src/engine/optimizer.js'));
    assert.equal(h.calls.skipWaiting, 0, 'skipWaiting must not fire before pre-cache completes');

    addAllDeferred.resolve();
    await Promise.all(h.calls.waitUntil);
    assert.equal(h.calls.skipWaiting, 1, 'skipWaiting runs inside the waitUntil chain');
  });

  test('activate deletes only stale wattwindow- caches with clients.claim inside waitUntil', async () => {
    const deleteDeferred = deferred();
    const h = createHarness({
      cacheNames: ['wattwindow-v4-static', 'wattwindow-v5-static', 'wattwindow-v6-static', 'wattwindow-v7-static', 'wattwindow-v8-static', 'wattwindow-v9-static', 'wattwindow-v10-static', 'wattwindow-v11-static', 'wattwindow-v12-static', 'wattwindow-v13-static', 'wattwindow-v14-static', 'wattwindow-v15-static', 'wattwindow-v16-static', 'wattwindow-v18-static', 'wattwindow-v19-static', 'wattwindow-v20-static', 'other-app-v1'],
      deleteImpl: () => deleteDeferred.promise,
    });
    const event = h.makeEvent({});
    h.dispatch('activate', event);

    assert.equal(h.calls.waitUntil.length, 1, 'waitUntil registered synchronously during activate dispatch');
    assert.equal(h.calls.waitUntilLate, 0);

    await tick();
    assert.deepEqual(
      h.calls.delete,
      ['wattwindow-v4-static', 'wattwindow-v5-static', 'wattwindow-v6-static', 'wattwindow-v7-static', 'wattwindow-v8-static', 'wattwindow-v9-static', 'wattwindow-v10-static', 'wattwindow-v11-static', 'wattwindow-v12-static', 'wattwindow-v13-static', 'wattwindow-v14-static', 'wattwindow-v15-static', 'wattwindow-v16-static', 'wattwindow-v18-static', 'wattwindow-v19-static'],
      'only stale wattwindow- caches are deleted; unrelated caches untouched'
    );
    assert.equal(h.calls.claim, 0, 'clients.claim must not fire before cleanup completes');

    deleteDeferred.resolve(true);
    await Promise.all(h.calls.waitUntil);
    assert.equal(h.calls.claim, 1, 'clients.claim runs inside the waitUntil chain');
  });

  test('fetch serves cached assets from the scoped cache with ignoreSearch and no network', async () => {
    const h = createHarness({
      store: [[ORIGIN + '/styles.css', { body: 'cached-css' }]],
    });
    const event = h.makeEvent({ method: 'GET', url: ORIGIN + '/styles.css', mode: 'same-origin' });
    h.dispatch('fetch', event);

    assert.equal(h.calls.waitUntil.length, 1, 'waitUntil registered synchronously during fetch dispatch');
    assert.equal(h.calls.respondWith.length, 1, 'respondWith registered synchronously during fetch dispatch');
    assert.equal(h.calls.waitUntilLate, 0);
    assert.equal(h.calls.respondWithLate, 0);

    const response = await h.calls.respondWith[0];
    assert.deepEqual(response, { body: 'cached-css' });
    assert.equal(h.calls.fetch.length, 0, 'no network fetch for cached assets');
    assert.equal(h.calls.put.length, 0, 'no cache write on a cache hit');
    assert.deepEqual(h.calls.open, ['wattwindow-v20-static'], 'reads scoped to the v20 cache');
    assert.equal(h.calls.match.length, 1);
    assert.equal(h.calls.match[0].options.ignoreSearch, true, 'cache.match uses ignoreSearch: true');
    await Promise.all(h.calls.waitUntil);
  });

  test('fetch navigation registers waitUntil synchronously and it covers cache.put', async () => {
    const putDeferred = deferred();
    const h = createHarness({
      fetchImpl: () => Promise.resolve({ ok: true, body: 'fresh', clone: () => ({ cloned: true }) }),
      putImpl: () => putDeferred.promise,
    });
    const event = h.makeEvent({ method: 'GET', url: ORIGIN + '/', mode: 'navigate' });
    h.dispatch('fetch', event);

    assert.equal(h.calls.waitUntil.length, 1, 'waitUntil registered during dispatch, never inside .then()');
    assert.equal(h.calls.waitUntilLate, 0, 'no late waitUntil (real browsers throw InvalidStateError)');
    assert.equal(h.calls.respondWith.length, 1);

    const response = await h.calls.respondWith[0];
    assert.equal(response.body, 'fresh', 'respondWith resolves with the network response');
    assert.equal(h.calls.put.length, 1, 'cache.put called for the successful navigation response');
    assert.deepEqual(h.calls.put[0].response, { cloned: true }, 'the cloned response is written');

    let settled = false;
    const waitPromise = h.calls.waitUntil[0];
    waitPromise.then(() => {
      settled = true;
    });
    await tick();
    assert.equal(settled, false, 'waitUntil promise still pending while cache.put is in flight');

    putDeferred.resolve();
    await waitPromise;
    assert.equal(settled, true, 'waitUntil resolves only after cache.put completes');
    assert.equal(h.calls.match[0].options.ignoreSearch, true);
  });

  test('fetch navigation offline falls back to the scoped cached index.html with ignoreSearch', async () => {
    const h = createHarness({
      store: [['./index.html', { body: 'offline-shell' }]],
      fetchImpl: () => Promise.reject(new Error('network down')),
    });
    const event = h.makeEvent({ method: 'GET', url: ORIGIN + '/some/deep/link', mode: 'navigate' });
    h.dispatch('fetch', event);

    const response = await h.calls.respondWith[0];
    assert.deepEqual(response, { body: 'offline-shell' }, 'offline navigation serves the pre-cached shell');
    const fallback = h.calls.match.find((m) => m.key === './index.html');
    assert.ok(fallback, 'fallback read goes through the scoped cache handle');
    assert.equal(fallback.options.ignoreSearch, true, 'fallback match uses ignoreSearch: true');
    assert.equal(h.calls.put.length, 0, 'no cache write when the network fails');
    await Promise.all(h.calls.waitUntil);
  });

  test('fetch navigation with a non-ok response is served but not written to cache', async () => {
    const h = createHarness({
      fetchImpl: () => Promise.resolve({ ok: false, status: 404, clone: () => ({}) }),
    });
    const event = h.makeEvent({ method: 'GET', url: ORIGIN + '/missing', mode: 'navigate' });
    h.dispatch('fetch', event);

    const response = await h.calls.respondWith[0];
    assert.equal(response.status, 404);
    assert.equal(h.calls.put.length, 0, 'only ok responses are cached');
    await Promise.all(h.calls.waitUntil);
  });

  test('fetch non-navigation uncached request fails cleanly with no network and no write', async () => {
    const h = createHarness({
      fetchImpl: () => Promise.resolve({ ok: true, clone: () => ({}) }),
    });
    const event = h.makeEvent({ method: 'GET', url: ORIGIN + '/src/missing.js', mode: 'same-origin' });
    h.dispatch('fetch', event);

    const response = await h.calls.respondWith[0];
    assert.deepEqual(response, { type: 'error' }, 'non-pre-cached assets fail cleanly');
    assert.equal(h.calls.fetch.length, 0, 'non-navigation requests never hit the network');
    assert.equal(h.calls.put.length, 0);
    await Promise.all(h.calls.waitUntil);
  });

  test('fetch ignores non-GET requests', () => {
    const h = createHarness({});
    const event = h.makeEvent({ method: 'POST', url: ORIGIN + '/', mode: 'same-origin' });
    h.dispatch('fetch', event);
    assert.equal(h.calls.respondWith.length, 0);
    assert.equal(h.calls.waitUntil.length, 0);
    assert.equal(h.calls.open.length, 0);
  });

  test('fetch ignores cross-origin requests', () => {
    const h = createHarness({});
    const event = h.makeEvent({ method: 'GET', url: 'https://other.origin/x', mode: 'cors' });
    h.dispatch('fetch', event);
    assert.equal(h.calls.respondWith.length, 0);
    assert.equal(h.calls.waitUntil.length, 0);
    assert.equal(h.calls.open.length, 0);
  });
});

// ---------------------------------------------------------------------------
// Skip-link touch target regression (WCAG 2.5.5: at least 44px)
// ---------------------------------------------------------------------------

describe('skip-link touch target', () => {
  test('base .skip-link rule declares min-height of at least 44px', () => {
    const m = CSS.match(/\.skip-link\s*\{([^}]*)\}/);
    assert.ok(m, '.skip-link base rule exists in styles.css');
    const minHeight = m[1].match(/min-height:\s*(\d+(?:\.\d+)?)px/);
    assert.ok(minHeight, '.skip-link declares a px min-height');
    assert.ok(
      parseFloat(minHeight[1]) >= 44,
      `skip-link min-height ${minHeight[1]}px must be >= 44px (was 42px on mobile)`
    );
  });
});

// ---------------------------------------------------------------------------
// Radio input touch target regression (WCAG 2.5.5: at least 44x44px on the
// input element itself, not just its wrapping label)
// ---------------------------------------------------------------------------

describe('radio input touch target', () => {
  const RADIO_RULE = /\.radio-label\s+input\[type='radio'\]\s*\{([^}]*)\}/;

  test('base .radio-label input[type=radio] rule exists in styles.css', () => {
    const m = CSS.match(RADIO_RULE);
    assert.ok(m, '.radio-label input[type=radio] base rule exists in styles.css');
  });

  test('radio input declares min-width of at least 44px', () => {
    const m = CSS.match(RADIO_RULE);
    assert.ok(m, 'radio rule found');
    const minWidth = m[1].match(/min-width:\s*(\d+(?:\.\d+)?)px/);
    assert.ok(minWidth, 'radio input declares a px min-width');
    assert.ok(
      parseFloat(minWidth[1]) >= 44,
      `radio min-width ${minWidth[1]}px must be >= 44px (was 24px in isolation)`
    );
  });

  test('radio input declares min-height of at least 44px', () => {
    const m = CSS.match(RADIO_RULE);
    assert.ok(m, 'radio rule found');
    const minHeight = m[1].match(/min-height:\s*(\d+(?:\.\d+)?)px/);
    assert.ok(minHeight, 'radio input declares a px min-height');
    assert.ok(
      parseFloat(minHeight[1]) >= 44,
      `radio min-height ${minHeight[1]}px must be >= 44px (was 24px in isolation)`
    );
  });

  test('radio input uses appearance: none for custom ring/dot rendering', () => {
    const m = CSS.match(RADIO_RULE);
    assert.ok(m, 'radio rule found');
    assert.ok(
      m[1].includes('appearance: none'),
      'radio input uses appearance: none so the 44px box renders a clean centered ring'
    );
  });

  test('radio input preserves a :focus-visible outline', () => {
    assert.ok(
      /\.radio-label\s+input\[type='radio'\]:focus-visible\s*\{[^}]*outline\s*:/.test(CSS),
      'radio input has a :focus-visible rule with an outline'
    );
  });

  test('radio input ::before ring border uses --border-strong (>= 3.0:1 per contrast suite)', () => {
    const m = CSS.match(/\.radio-label\s+input\[type='radio'\]::before\s*\{([^}]*)\}/);
    assert.ok(m, 'radio ::before rule exists');
    assert.ok(
      m[1].includes('var(--border-strong)'),
      'ring border uses --border-strong, verified >= 3.0:1 on --bg-elevated in both themes'
    );
  });
});
