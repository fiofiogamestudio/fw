import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicJson, digest, fileDigest, readJson } from '../src/core/files.mjs';
import { atomicArtifactJson, maxArtifactJsonBytes, readArtifactJson } from '../src/core/artifact-json.mjs';
import { listArtifacts, readArtifact, recordEvidence, validateArtifact } from '../src/core/build.mjs';
import { deliverArtifact } from '../src/core/delivery.mjs';
import { pckFixture, wasmFixture } from './fixtures/web-output.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fwb-large-inventory-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert(path.basename(root).startsWith('fwb-large-inventory-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const id = 'build_large_inventory_fixture', directory = path.join(root, '.local/fwb/artifacts', id);
  const out = path.join(directory, 'out'); fs.mkdirSync(out, { recursive: true });
  const outputs = { 'index.html': '<!doctype html><title>Metadata fixture</title>', 'index.js': '// synthetic engine fixture', 'index.wasm': wasmFixture(), 'index.pck': pckFixture() };
  for (const [name, value] of Object.entries(outputs)) fs.writeFileSync(path.join(out, name), value);
  // Synthetic metadata tests storage/API round trips, not an actual Godot build.
  const files = Array.from({ length: 30000 }, (_, index) => ({ path: `authoring/原件 ${index}-${'x'.repeat(90)}.json`, sha256: digest(String(index)), size: index }));
  const manifest = { schemaVersion: 1, id, target: 'web', profile: 'release', status: 'built',
    source: { files, sha256: digest(JSON.stringify(files)), gitRevision: null },
    outputs: Object.keys(outputs).map(name => ({ path: `out/${name}`, size: fs.statSync(path.join(out, name)).size, sha256: fileDigest(path.join(out, name)) })),
    validation: { package: 'not-tested', runtime: 'not-tested', platform: 'not-tested' } };
  assert(Buffer.byteLength(JSON.stringify(manifest)) > 4 * 1024 * 1024);
  atomicArtifactJson(path.join(directory, 'manifest.json'), manifest);
  return { root, id, directory, manifest };
}

test('large complete source inventories survive artifact validation and evidence updates', async t => {
  const f = fixture(t);
  assert.deepEqual(readArtifact(f.root, f.id).source, f.manifest.source);
  assert.deepEqual(listArtifacts(f.root)[0].source, f.manifest.source);
  assert.equal((await validateArtifact(f.root, f.id)).ok, true);
  assert.equal(readArtifact(f.root, f.id).source.sha256, f.manifest.source.sha256);
  const evidence = path.join(f.root, 'report.txt'); fs.writeFileSync(evidence, 'Synthetic test evidence; no runtime acceptance.');
  await recordEvidence(f.root, f.id, { kind: 'runtime', result: 'failed', file: evidence });
  const stored = readArtifact(f.root, f.id);
  assert.deepEqual(stored.source, f.manifest.source);
  assert.equal(stored.validation.package, 'passed');
  assert.equal(stored.validation.runtime, 'failed');
  assert.equal(stored.validation.platform, 'not-tested');
  assert.equal(stored.evidence.length, 1);
});

test('the artifact budget does not relax the ordinary 4 MiB JSON limit or its own 64 MiB bound', t => {
  const f = fixture(t), filename = path.join(f.directory, 'manifest.json');
  assert.throws(() => readJson(filename), { code: 'oversize-json' });
  const original = fs.readFileSync(filename);
  assert.throws(() => atomicJson(filename, f.manifest), { code: 'oversize-json' });
  assert.deepEqual(fs.readFileSync(filename), original);
  assert.throws(() => atomicArtifactJson(filename, { oversized: 'x'.repeat(maxArtifactJsonBytes) }), { code: 'oversize-json' });
  assert.deepEqual(fs.readFileSync(filename), original);
  assert.deepEqual(fs.readdirSync(f.directory).sort(), ['manifest.json', 'out']);
  const oversized = path.join(f.directory, 'oversized.json');
  fs.writeFileSync(oversized, ''); fs.truncateSync(oversized, maxArtifactJsonBytes + 1);
  assert.throws(() => readArtifactJson(oversized), { code: 'oversize-json' });
});

test('large prepared input indexes remain readable and still reject changed snapshot dependencies', async t => {
  const f = fixture(t), stage = path.join(f.directory, 'project'); fs.mkdirSync(stage);
  const script = path.join(stage, 'validate.mjs'); fs.writeFileSync(script, 'throw new Error("A stale snapshot must not execute");');
  const index = path.join(f.directory, 'delivery-validation-inputs.json');
  atomicArtifactJson(index, { schemaVersion: 1, exclude: [], files: f.manifest.source.files });
  assert(fs.statSync(index).size > 4 * 1024 * 1024);
  f.manifest.deliveryValidation = { script: 'validate.mjs', sha256: fileDigest(script), inputs: { path: path.basename(index), sha256: fileDigest(index) } };
  atomicArtifactJson(path.join(f.directory, 'manifest.json'), f.manifest);
  await assert.rejects(deliverArtifact(f.root, f.id, { destination: path.join(f.root, 'delivery') }), { code: 'changed-validation-inputs' });
  assert.deepEqual(readArtifact(f.root, f.id).source, f.manifest.source);
});
