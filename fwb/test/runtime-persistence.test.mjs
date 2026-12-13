import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import { createHash, webcrypto } from 'node:crypto';

const source = fs.readFileSync(new URL('../runtime/web/fwb-web.js', import.meta.url), 'utf8');
function fixture() {
  const pendingDigests = new Set();
  function digest(...args) {
    const result = webcrypto.subtle.digest(...args);
    pendingDigests.add(result);
    const settled = () => pendingDigests.delete(result);
    result.then(settled, settled);
    return result;
  }
  async function flush() {
    // IndexedDB callbacks run in microtasks; SHA-256 runs on the native worker pool.
    do {
      await Promise.allSettled([...pendingDigests]);
      await new Promise(resolve => setImmediate(resolve));
    } while (pendingDigests.size);
  }
  let now = 0, sequence = 0;
  const timers = new Map(), handlers = {}, events = [], entries = new Map(), reads = [];
  const metrics = { opens: 0, closes: 0, blocked: false, unavailable: false, held: false, heldRequests: [], heldRead: false, heldReads: [], readError: null, hashError: null, heldHash: false, heldHashes: [] };
  const db = {
    close() { metrics.closes++; },
    transaction(store, mode) {
      assert.equal(store, 'FILE_DATA'); assert.equal(mode, 'readonly');
      const tx = { pending: [], objectStore() { return { get(path) {
        const request = {};
        tx.pending.push([path, request]); return request;
      } }; } };
      const complete = () => {
        reads.push(tx.pending.map(([path]) => path));
        if (metrics.readError) { tx.error = metrics.readError; tx.onerror?.(); return; }
        for (const [path, request] of tx.pending) { request.result = entries.get(path); request.onsuccess?.(); }
        tx.oncomplete?.();
      };
      queueMicrotask(() => { if (metrics.heldRead) metrics.heldReads.push(complete); else complete(); });
      return tx;
    },
  };
  const crypto = { subtle: { digest(...args) {
    if (metrics.hashError) return Promise.reject(metrics.hashError);
    if (metrics.heldHash) return new Promise((resolve, reject) => metrics.heldHashes.push(() => digest(...args).then(resolve, reject)));
    return digest(...args);
  } } };
  const context = vm.createContext({ crypto, Uint8Array, Date: { now: () => now }, performance: { now: () => now },
    setTimeout(callback, ms) { const id = ++sequence; timers.set(id, { callback, at: now + ms }); return id; },
    clearTimeout(id) { timers.delete(id); },
    document: { hidden: false, addEventListener(name, fn) { handlers[name] = fn; } },
    addEventListener(name, fn) { handlers[name] = fn; },
    indexedDB: { open(name) {
      assert.equal(name, '/userfs'); metrics.opens++;
      const request = { result: db };
      queueMicrotask(() => {
        if (metrics.held) { metrics.heldRequests.push(request); return; }
        if (metrics.unavailable) { request.onerror?.(); return; }
        if (metrics.blocked) request.onblocked?.();
        request.onsuccess?.();
      });
      return request;
    } },
  });
  vm.runInContext(source, context);
  context.FWBWeb.initialize(json => { const event = JSON.parse(json); if (event.type === 'persistence') events.push(event); });
  const file = (name, text) => ({ path: '/userfs/slot/' + name, size: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') });
  const put = (name, text) => entries.set('/userfs/slot/' + name, { contents: Uint8Array.from(Buffer.from(text)) });
  const watch = (id, files) => context.FWBWeb.watchPersistence(JSON.stringify({ id, files }));
  const advance = async ms => { now += ms; for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback(); } await flush(); };
  const elapseWithoutDispatch = ms => { now += ms; };
  return { events, metrics, handlers, file, put, watch, advance, elapseWithoutDispatch, flush, reads, context };
}

test('acknowledges exact main and sidecar hashes in a single readonly transaction', async () => {
  const f = fixture(); f.put('main.cfg', 'one'); f.put('main.cfg.ads.cfg', 'old');
  const files = [f.file('main.cfg', 'one'), f.file('main.cfg.ads.cfg', 'new')];
  f.watch('generation1', files); await f.flush();
  assert.equal(f.events.at(-1).state, 'verifying');
  let prevented = false;
  f.handlers.beforeunload({ preventDefault() { prevented = true; } }); assert.equal(prevented, true);
  f.put('main.cfg.ads.cfg', 'new'); await f.advance(100);
  assert.equal(f.events.at(-1).state, 'confirmed');
  assert.ok(f.reads.every(paths => paths.length === 2));
  assert.equal(f.metrics.opens, f.metrics.closes);
  prevented = false; f.handlers.beforeunload({ preventDefault() { prevented = true; } }); assert.equal(prevented, false);
  f.watch('generation2', [f.file('main.cfg', 'two')]); await f.flush();
  assert.equal(f.events.at(-1).state, 'verifying');
  f.put('main.cfg', 'two'); await f.advance(100); assert.equal(f.events.at(-1).id, 'generation2'); assert.equal(f.events.at(-1).state, 'confirmed');
});

test('timeout stays unknown; only identical generation retry may complete', async () => {
  const f = fixture(), files = [f.file('main.cfg', 'candidate')];
  f.watch('same', files); await f.flush(); await f.advance(10000);
  assert.equal(f.events.at(-1).state, 'unknown');
  f.watch('other', files); assert.match(f.events.at(-1).message, /already pending/);
  f.watch('same', [f.file('main.cfg', 'changed')]); assert.match(f.events.at(-1).message, /changed/);
  f.put('main.cfg', 'candidate'); f.watch('same', files); await f.flush();
  assert.equal(f.events.at(-1).state, 'confirmed');
  assert.equal(f.events.filter(event => event.state === 'confirmed').length, 1);
});

test('a wall-clock adjustment does not shorten the confirmation window', async () => {
  const f = fixture(), files = [f.file('main.cfg', 'candidate')];
  f.watch('same', files);
  await f.flush();
  f.context.Date.now = () => 60000;
  f.put('main.cfg', 'candidate');
  await f.advance(100);
  assert.deepEqual(f.events.map(event => event.state), ['verifying', 'confirmed']);
  assert.equal(diagnostic(f).attempts[0].matchedAtMs, 100);
});

test('a hash completing at the elapsed deadline cannot race ahead of a delayed timer', async () => {
  const f = fixture(), files = [f.file('main.cfg', 'candidate')];
  f.put('main.cfg', 'candidate');
  f.metrics.heldHash = true;
  f.watch('same', files);
  await f.flush();
  f.elapseWithoutDispatch(10000);
  f.metrics.heldHash = false;
  f.metrics.heldHashes[0]();
  await f.flush();
  await f.advance(1);
  assert.deepEqual(f.events.map(event => event.state), ['verifying', 'unknown']);
  const record = diagnostic(f).attempts[0];
  assert.equal(record.timeoutStage, 'hash');
  assert.equal(record.discardedCompletion, 'timed_out');
  f.watch('same', files);
  await f.flush();
  assert.deepEqual(f.events.map(event => event.state), ['verifying', 'unknown', 'verifying', 'confirmed']);
});

test('stale late completion cannot acknowledge a retried attempt', async () => {
  const f = fixture(), files = [f.file('main.cfg', 'candidate')];
  f.metrics.held = true; f.watch('same', files); await f.flush(); await f.advance(10000);
  assert.equal(f.events.at(-1).state, 'unknown');
  f.metrics.held = false; f.watch('same', files); await f.flush();
  f.put('main.cfg', 'candidate');
  for (const request of f.metrics.heldRequests) request.onsuccess();
  await f.flush(); assert.equal(f.events.at(-1).state, 'verifying');
  assert.equal(diagnostic(f).attempts[0].discardedCompletion, 'stale_attempt');
  assert.equal(diagnostic(f).attempts[0].state, 'unknown');
  await f.advance(100); assert.equal(f.events.at(-1).state, 'confirmed');
  assert.equal(f.events.filter(event => event.state === 'confirmed').length, 1);
});

test('storage errors never produce success and blocked late opens close connections', async () => {
  const f = fixture(); f.metrics.blocked = true;
  f.watch('blocked', [f.file('main.cfg', 'one')]); await f.flush(); await f.advance(10000);
  assert.equal(f.events.at(-1).state, 'unknown');
  assert.equal(f.metrics.opens, f.metrics.closes);
  assert.equal(f.events.some(event => event.state === 'confirmed'), false);
});

test('rejects cross namespace and traversal without opening IndexedDB', () => {
  const f = fixture(), first = f.file('main.cfg', 'one'), second = f.file('main.cfg.ads.cfg', 'two');
  second.path = '/userfs/other/ads.cfg'; f.watch('bad', [first, second]);
  assert.equal(f.events.at(-1).state, 'unknown'); assert.equal(f.metrics.opens, 0);
  first.path = '/userfs/slot/../main.cfg'; f.watch('bad', [first]);
  assert.equal(f.events.at(-1).state, 'unknown'); assert.equal(f.metrics.opens, 0);
});

const diagnostic = f => JSON.parse(f.context.FWBWeb.persistenceDiagnostics());

test('diagnostics keep timeout stage and a late matching read without accepting it', async () => {
  const f = fixture(), files = [f.file('main.cfg', 'candidate')];
  f.put('main.cfg', 'candidate'); f.metrics.held = true;
  f.watch('same', files); await f.flush();
  assert.equal(diagnostic(f).attempts[0].stage, 'idb_open');
  await f.advance(10000);
  let record = diagnostic(f).attempts[0];
  assert.equal(record.state, 'unknown'); assert.equal(record.timeoutStage, 'idb_open');
  assert.equal(record.timedOutAtMs, 10000); assert.equal(record.lastReadCompletedAtMs, null);
  f.metrics.heldRequests[0].onsuccess(); await f.flush();
  record = diagnostic(f).attempts[0];
  assert.equal(record.stage, 'late_match'); assert.equal(record.discardedCompletion, 'timed_out');
  assert.equal(record.matchedAtMs, 10000); assert.equal(record.lastReadCompletedAtMs, 10000);
  assert.equal(f.events.at(-1).state, 'unknown');
  assert.equal(f.events.filter(event => event.state === 'confirmed').length, 0);
  f.metrics.held = false; f.watch('same', files); await f.flush();
  assert.equal(f.events.at(-1).state, 'confirmed');
  const [previous, retry] = diagnostic(f).attempts;
  assert.equal(previous.generation, retry.generation); assert.equal(retry.attempt, previous.attempt + 1);
  assert.equal(previous.state, 'unknown'); assert.equal(retry.state, 'confirmed');
  assert.equal(f.metrics.opens, f.metrics.closes);
});

test('diagnostics retain blocked errors even when the unchanged timeout message masks them', async () => {
  const f = fixture(); f.metrics.blocked = true;
  f.watch('blocked', [f.file('main.cfg', 'one')]); await f.flush(); await f.advance(10000);
  assert.equal(f.events.at(-1).message, 'Persistence confirmation timed out');
  const record = diagnostic(f).attempts[0];
  assert.equal(record.lastErrorCode, 'idb_blocked'); assert.equal(record.lastErrorName, 'Error');
  assert.equal(record.lastErrorAtMs, 0); assert.equal(record.timeoutStage, 'poll_wait');
  assert.equal(record.timedOutAtMs, 10000); assert.equal(record.lastReadCompletedAtMs, 0);
});

test('diagnostics separate pending read and hash phases without weakening timeout', async () => {
  for (const phase of ['read', 'hash']) {
    const f = fixture(); f.put('main.cfg', 'one');
    f.metrics[phase === 'read' ? 'heldRead' : 'heldHash'] = true;
    f.watch('same', [f.file('main.cfg', 'one')]); await f.flush();
    assert.equal(diagnostic(f).attempts[0].stage, phase === 'read' ? 'idb_read' : 'hash');
    await f.advance(10000);
    const pending = diagnostic(f).attempts[0];
    assert.equal(pending.timeoutStage, phase === 'read' ? 'idb_read' : 'hash');
    assert.equal(pending.lastReadCompletedAtMs, null);
    f.metrics[phase === 'read' ? 'heldRead' : 'heldHash'] = false;
    for (const release of f.metrics[phase === 'read' ? 'heldReads' : 'heldHashes']) release();
    await f.flush();
    assert.equal(f.events.at(-1).state, 'unknown');
    assert.equal(diagnostic(f).attempts[0].discardedCompletion, 'timed_out');
  }
});

test('diagnostics classify read and digest errors without retaining their message or arbitrary name', async () => {
  for (const [kind, code, name] of [['readError', 'idb_read_error', 'AbortError'], ['hashError', 'hash_error', 'untrusted-secret-name']]) {
    const f = fixture(); f.put('private-save.cfg', 'private-save-contents');
    f.metrics[kind] = { name, message: '/userfs/private-save-contents', toString: () => '/userfs/private-save-contents' };
    f.watch('private-request-id', [f.file('private-save.cfg', 'private-save-contents')]); await f.flush();
    const record = diagnostic(f).attempts[0];
    assert.equal(record.lastErrorCode, code);
    assert.equal(record.lastErrorName, kind === 'readError' ? 'AbortError' : 'Error');
    const text = f.context.FWBWeb.persistenceDiagnostics();
    for (const secret of ['private-save', 'private-request-id', '/userfs', 'untrusted-secret-name']) assert.equal(text.includes(secret), false);
    assert.equal(f.events.some(event => event.state === 'confirmed'), false);
  }
});

test('diagnostics distinguish missing, different-sized and same-sized wrong bytes', async () => {
  for (const [actual, expected] of [[null, 'file_missing'], ['long', 'size_mismatch'], ['two', 'hash_mismatch']]) {
    const f = fixture(); if (actual !== null) f.put('main.cfg', actual);
    f.watch('same', [f.file('main.cfg', 'one')]); await f.flush();
    const record = diagnostic(f).attempts[0];
    assert.equal(record.lastMismatch, expected); assert.equal(record.fileIndex, 0);
    assert.equal(record.lastErrorCode, ''); assert.equal(record.reads, 1);
    assert.equal(f.events.at(-1).state, 'verifying');
  }
});

test('diagnostics distinguish unavailable APIs from an IndexedDB open error', async () => {
  for (const mode of ['unavailable', 'open-error']) {
    const f = fixture();
    if (mode === 'unavailable') f.context.indexedDB = undefined;
    else f.metrics.unavailable = true;
    f.watch('same', [f.file('main.cfg', 'one')]); await f.flush(); await f.advance(10000);
    const record = diagnostic(f).attempts[0];
    assert.equal(record.lastErrorCode, mode === 'unavailable' ? 'storage_unavailable' : 'idb_open_error');
    assert.equal(record.reads, mode === 'unavailable' ? 0 : 1);
    assert.equal(record.lastReadCompletedAtMs, mode === 'unavailable' ? null : 0);
    assert.equal(record.state, 'unknown');
    assert.equal(f.events.some(event => event.state === 'confirmed'), false);
  }
});

test('diagnostic history is bounded, detached and excludes identifiers, paths, hashes and contents', async () => {
  const f = fixture(), files = [f.file('private-save.cfg', 'private-save-contents')];
  f.put('private-save.cfg', 'private-save-contents');
  for (let index = 0; index < 20; index++) { f.watch('private-request-' + index, files); await f.flush(); }
  const snapshot = diagnostic(f);
  assert.equal(snapshot.limit, 16); assert.equal(snapshot.attempts.length, 16);
  assert.equal(snapshot.attempts[0].attempt, 5); assert.equal(snapshot.attempts.at(-1).attempt, 20);
  assert.equal(snapshot.attempts.at(-1).generation, 20);
  const text = f.context.FWBWeb.persistenceDiagnostics();
  for (const secret of ['private-save', 'private-request', '/userfs', files[0].sha256]) assert.equal(text.includes(secret), false);
  snapshot.attempts.at(-1).state = 'tampered'; snapshot.attempts.pop();
  assert.equal(diagnostic(f).attempts.length, 16); assert.equal(diagnostic(f).attempts.at(-1).state, 'confirmed');
  f.watch('private-request-rejected', [{ ...files[0], path: '/userfs/slot/../private-save.cfg' }]);
  assert.equal(diagnostic(f).attempts.at(-1).lastErrorCode, 'request_rejected');
  assert.equal(f.context.FWBWeb.persistenceDiagnostics().includes('private-'), false);
});
