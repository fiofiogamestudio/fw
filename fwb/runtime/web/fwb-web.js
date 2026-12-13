/* Shared browser environment. No SDK, gameplay state or save data is stored here. */
(function installFWBWeb(root) {
  'use strict';
  let listener;
  const emit = payload => { if (listener) listener(JSON.stringify(payload)); };
  const visibility = () => emit({ type: 'environment', reason: 'page_hidden', active: root.document?.hidden === true });
  const lifecycle = (reason, active) => () => emit({ type: 'environment', reason, active });
  // A read-back acknowledgement, not another save store. Only IDBFS writes bytes.
  let persistence = null;
  let attempt = 0;
  let generation = 0;
  const diagnosticLimit = 16, diagnostics = [];
  const clock = () => root.performance.now();
  const errorNames = new Set(['Error', 'TypeError', 'SyntaxError', 'AbortError', 'ConstraintError', 'DataError', 'DataCloneError', 'InvalidAccessError', 'InvalidStateError', 'NotFoundError', 'NotReadableError', 'NotSupportedError', 'OperationError', 'QuotaExceededError', 'SecurityError', 'TransactionInactiveError', 'UnknownError', 'VersionError']);
  function diagnosticStep(record, stage, fields = {}) {
    record.elapsedMs = Math.max(0, clock() - record.startedAtMs);
    Object.assign(record, { stage }, fields);
  }
  function diagnosticError(record, code, error) {
    diagnosticStep(record, record.stage, { lastErrorCode: code, lastErrorName: errorNames.has(error?.name) ? error.name : 'Error' });
    record.lastErrorAtMs = record.elapsedMs;
    record.lastErrorRead = record.reads;
  }
  function newDiagnostic() {
    // Fixed fields only: never retain request IDs, paths, hashes, bytes or error messages.
    const record = { attempt: null, generation: null, state: 'verifying', stage: 'validation', startedAtMs: clock(), elapsedMs: 0, timeoutMs: 10000, fileCount: 0, reads: 0, lastReadStartedAtMs: null, lastReadCompletedAtMs: null, matchedAtMs: null, timedOutAtMs: null, timeoutStage: '', lastMismatch: '', fileIndex: null, lastErrorCode: '', lastErrorName: '', lastErrorAtMs: null, lastErrorRead: null, discardedCompletion: '' };
    diagnostics.push(record);
    if (diagnostics.length > diagnosticLimit) diagnostics.shift();
    return record;
  }
  const hex = bytes => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
  async function persistedFiles(files, diagnostic) {
    diagnosticStep(diagnostic, 'idb_open');
    let openCode = 'idb_open_error';
    const db = await new Promise((resolve, reject) => {
      let settled = false;
      const request = root.indexedDB.open('/userfs');
      const fail = error => { if (!settled) { settled = true; reject(error); } };
      request.onupgradeneeded = () => { openCode = 'idb_unmounted'; request.transaction.abort(); fail(new Error('IDBFS not mounted')); };
      request.onerror = () => fail(request.error || new Error('IndexedDB unavailable'));
      request.onblocked = () => { openCode = 'idb_blocked'; fail(new Error('IndexedDB blocked')); };
      request.onsuccess = () => {
        if (settled) { request.result.close(); return; }
        settled = true;
        resolve(request.result);
      };
    }).catch(error => { diagnosticError(diagnostic, openCode, error); throw error; });
    let entries;
    try {
      diagnosticStep(diagnostic, 'idb_read');
      entries = await new Promise((resolve, reject) => {
        const tx = db.transaction('FILE_DATA', 'readonly');
        const values = new Array(files.length);
        files.forEach((file, index) => {
          const request = tx.objectStore('FILE_DATA').get(file.path);
          request.onsuccess = () => { values[index] = request.result; };
        });
        tx.oncomplete = () => resolve(values);
        tx.onerror = tx.onabort = () => reject(tx.error || new Error('IndexedDB read failed'));
      });
    } catch (error) {
      diagnosticError(diagnostic, 'idb_read_error', error);
      throw error;
    } finally { db.close(); }
    for (let index = 0; index < files.length; index += 1) {
      diagnosticStep(diagnostic, 'hash', { fileIndex: index });
      const contents = entries[index]?.contents;
      if (!contents || contents.byteLength !== files[index].size) {
        diagnostic.lastMismatch = !contents ? 'file_missing' : 'size_mismatch';
        return false;
      }
      let digest;
      try { digest = await root.crypto.subtle.digest('SHA-256', contents); }
      catch (error) { diagnosticError(diagnostic, 'hash_error', error); throw error; }
      if (hex(digest) !== files[index].sha256) { diagnostic.lastMismatch = 'hash_mismatch'; return false; }
    }
    return true;
  }
  function watchPersistence(serialized) {
    const diagnostic = newDiagnostic();
    let request;
    try {
      request = JSON.parse(serialized);
      if (!request || typeof request.id !== 'string' || !Array.isArray(request.files) || !request.files.length || request.files.length > 4) throw new Error('Invalid persistence request');
      let directory = '';
      for (const file of request.files) {
        if (!/^\/userfs\/[^\u0000]+$/.test(file.path) || file.path.split('/').some(p => p === '..' || p === '.') || !/^[0-9a-f]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 9 * 1024 * 1024) throw new Error('Invalid persistence file');
        const parent = file.path.slice(0, file.path.lastIndexOf('/'));
        if (directory && directory !== parent) throw new Error('Mixed persistence namespace');
        directory = parent;
      }
      if (persistence && persistence.id !== request.id) throw new Error('Persistence already pending');
      if (persistence && JSON.stringify(persistence.files) !== JSON.stringify(request.files)) throw new Error('Persistence request changed');
    } catch (error) {
      diagnosticStep(diagnostic, 'validation', { state: 'unknown' });
      diagnosticError(diagnostic, 'request_rejected', error);
      emit({ type: 'persistence', id: request?.id || '', state: 'unknown', message: String(error) });
      return;
    }
    if (!persistence) generation++;
    persistence = request;
    const token = ++attempt;
    Object.assign(diagnostic, { attempt: token, generation, fileCount: request.files.length });
    const deadline = clock() + diagnostic.timeoutMs;
    const current = () => persistence === request && token === attempt;
    let timedOut = false;
    const timeOut = (message = 'Persistence confirmation timed out') => {
      if (!current() || timedOut) return;
      timedOut = true;
      const stage = diagnostic.stage;
      diagnosticStep(diagnostic, 'timeout', { state: 'unknown', timeoutStage: stage });
      diagnostic.timedOutAtMs = diagnostic.elapsedMs;
      emit({ type: 'persistence', id: request.id, state: 'unknown', message });
    };
    const timer = root.setTimeout(timeOut, diagnostic.timeoutMs);
    emit({ type: 'persistence', id: request.id, state: 'verifying' });
    (async () => {
      let lastError = '';
      while (current() && !timedOut && clock() < deadline) {
        let readStarted = false;
        try {
          diagnosticStep(diagnostic, 'availability');
          if (!root.indexedDB || !root.crypto?.subtle) throw new Error('Persistent storage unavailable');
          diagnosticStep(diagnostic, 'read_start', { reads: diagnostic.reads + 1 });
          diagnostic.lastReadStartedAtMs = diagnostic.elapsedMs;
          readStarted = true;
          if (await persistedFiles(request.files, diagnostic)) {
            // An already queued digest continuation can run before the overdue timer task.
            if (clock() >= deadline) {
              root.clearTimeout(timer);
              timeOut();
            }
            diagnosticStep(diagnostic, 'matched');
            diagnostic.matchedAtMs = diagnostic.elapsedMs;
            if (!current() || timedOut) {
              diagnosticStep(diagnostic, 'late_match', { discardedCompletion: !current() ? 'stale_attempt' : 'timed_out' });
              return;
            }
            root.clearTimeout(timer);
            persistence = null;
            diagnosticStep(diagnostic, 'confirmed', { state: 'confirmed' });
            emit({ type: 'persistence', id: request.id, state: 'confirmed' });
            return;
          }
        } catch (error) {
          lastError = String(error);
          if (diagnostic.lastErrorRead !== diagnostic.reads) diagnosticError(diagnostic, 'storage_unavailable', error);
        } finally {
          diagnostic.elapsedMs = Math.max(0, clock() - diagnostic.startedAtMs);
          if (readStarted) diagnostic.lastReadCompletedAtMs = diagnostic.elapsedMs;
        }
        diagnosticStep(diagnostic, 'poll_wait');
        await new Promise(resolve => root.setTimeout(resolve, 100));
      }
      root.clearTimeout(timer);
      timeOut(lastError || undefined);
    })();
  }
  root.FWBWeb = {
    initialize(callback) {
      listener = callback;
      // Initial state is delivered after Godot has subscribed; hidden launches must start suspended.
      Promise.resolve().then(visibility);
    },
    storageStatus() {
      return JSON.stringify({ indexed_db_present: typeof root.indexedDB !== 'undefined', durability: 'unknown' });
    },
    persistenceDiagnostics() {
      return JSON.stringify({ limit: diagnosticLimit, attempts: diagnostics });
    },
    watchPersistence,
  };
  root.document?.addEventListener('visibilitychange', visibility);
  root.addEventListener?.('pagehide', lifecycle('page_hidden', true));
  root.addEventListener?.('pageshow', visibility);
  root.document?.addEventListener('freeze', lifecycle('page_frozen', true));
  root.document?.addEventListener('resume', lifecycle('page_frozen', false));
  // Auxiliary protection only. Hosts still wait for a confirmed byte generation.
  root.addEventListener?.('beforeunload', event => {
    if (!persistence) return;
    event.preventDefault();
    event.returnValue = '';
  });
})(globalThis);
