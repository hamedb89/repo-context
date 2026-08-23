import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

import {
  compileRepoMap,
  createReleaseChangeset,
  harvestContextTraces,
  loadRepoContext,
  listDiagnostics,
  summarizeDiagnostics,
  validateContextTraces,
  whereRepositoryConcept,
} from '../packages/repo-context/src/index.js';
import { runCli } from '../packages/repo-context/src/cli.js';

const writeJson = async (path, value) => {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
};

const fixture = async (required = true) => {
  const root = await mkdtemp(resolve(tmpdir(), 'repo-context-trace-'));
  await writeJson(resolve(root, 'repo-context.json'), {
    schemaVersion: 1,
    mapPath: 'repo-map.json',
    context: { required },
    workspace: { roots: ['packages'], localPackagePrefixes: ['@fixture/'], nativeBoundaries: [] },
    commands: { fallbackSearchRoots: ['packages'] },
  });
  await writeJson(resolve(root, 'packages/planner/package.json'), { name: '@fixture/planner' });
  await writeFile(resolve(root, 'packages/planner/engine.ts'), 'export const engine = true\n');
  await writeJson(resolve(root, 'packages/planner/.context.json'), {
    domain: 'planner',
    responsibility: 'Weekly schedule state machine',
    concepts: { 'planner-engine': 'engine.ts' },
    invariants: ['Use UTC epoch ms'],
    tags: ['core', 'client-safe'],
  });
  await writeJson(resolve(root, 'repo-map.json'), {
    version: 1,
    domains: [
      { id: 'planner', boundary: 'packages/planner', description: 'Planner', landmarks: [] },
    ],
    concepts: [],
  });
  return root;
};

test('harvests, validates, and compiles local traces deterministically', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const harvested = await harvestContextTraces(context);
  assert.deepEqual(
    harvested.files.map(({ path }) => path),
    ['packages/planner/.context.json'],
  );
  assert.equal((await validateContextTraces(context)).ok, true);
  const first = await compileRepoMap(context);
  const bytes = await readFile(resolve(root, '.f/repo-map.json'), 'utf8');
  const second = await compileRepoMap(context);
  assert.equal(await readFile(resolve(root, '.f/repo-map.json'), 'utf8'), bytes);
  assert.equal(first.fingerprint, second.fingerprint);
  assert.deepEqual(JSON.parse(bytes).traces[0].concepts, [
    { id: 'planner-engine', path: 'packages/planner/engine.ts' },
  ]);
  const result = await whereRepositoryConcept(context, 'planner-engine');
  assert.deepEqual(result.relevantPaths, ['packages/planner/engine.ts']);
});

test('creates an explicit patch, minor, or major release changeset', async (t) => {
  const root = await fixture(false);
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeJson(resolve(root, 'packages/repo-context/package.json'), {
    name: '@hamedb89/repo-context',
    version: '0.6.0',
  });
  const context = await loadRepoContext(root);
  const release = await createReleaseChangeset(context, 'minor');
  assert.equal(release.package, '@hamedb89/repo-context');
  assert.match(
    await readFile(resolve(root, release.changeset), 'utf8'),
    /"@hamedb89\/repo-context": minor/,
  );
  await assert.rejects(() => createReleaseChangeset(context, 'invalid'), {
    code: 'RELEASE_TYPE_INVALID',
  });
});

test('fails validation for missing concept anchors and missing required traces', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  await writeJson(resolve(root, 'packages/planner/.context.json'), {
    domain: 'unknown',
    concepts: { broken: 'missing.ts' },
  });
  const result = await validateContextTraces(context);
  assert.equal(result.ok, false);
  assert.ok(result.issues.some(({ code }) => code === 'CONTEXT_TAXONOMY_INVALID'));
  assert.ok(result.issues.some(({ code }) => code === 'MISSING_CONCEPT_PATH'));

  const output = [];
  const exitCode = await runCli(['--root', root, 'map', 'check', '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  });
  assert.equal(exitCode, 2);
  assert.equal(JSON.parse(output.join('')).data.ok, false);
});

test('records privacy-safe diagnostics and summarizes them', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  await writeJson(resolve(root, 'packages/planner/.context.json'), {
    domain: 'unknown',
    concepts: { broken: 'missing.ts' },
    secret: 'must-not-be-recorded',
  });
  const output = [];
  const exitCode = await runCli(
    ['--root', root, 'map', 'check', '--record-diagnostics', '--json'],
    {
      stdout: { write: (value) => output.push(value) },
      stderr: { write: (value) => output.push(value) },
    },
  );
  assert.equal(exitCode, 2);
  const records = await listDiagnostics(context);
  assert.ok(records.length >= 2);
  assert.equal(
    records.some((record) => JSON.stringify(record).includes('must-not-be-recorded')),
    false,
  );
  assert.equal(
    records.some((record) => 'message' in record),
    false,
  );
  const summary = await summarizeDiagnostics(context);
  assert.ok(summary.byCode.CONTEXT_TAXONOMY_INVALID >= 1);
});
