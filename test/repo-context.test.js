import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import {
  benchmarkContextPack,
  calibrateRepository,
  clearSemanticContextCache,
  clearCalibrationCache,
  compactDiscoveryResult,
  createContextPack,
  createSemanticContext,
  generateCalibrationCorpus,
  agentInstructions,
  auditKnowledge,
  auditRepositoryTokenCosts,
  createWorktreeHandoff,
  impactRepository,
  inspectRepositoryFile,
  inspectRepoMapDomain,
  jsonWithTokenEstimate,
  loadRepoContext,
  measureRepositorySavings,
  recordRepositorySavings,
  orientRepository,
  placeboCalibrationCorpus,
  recordCalibrationFeedback,
  rankTaskCandidates,
  runEvaluationSuite,
  runFalsificationSuite,
  readCalibration,
  parseKnowledge,
  queryKnowledge,
  searchRepository,
  inspectWorktree,
  summarizeRepositoryUsage,
  whereRepositoryConcept,
} from '../packages/repo-context/src/index.js';
import { runCli } from '../packages/repo-context/src/cli.js';

const writeJson = async (path, value) => {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
};

const execFileAsync = promisify(execFile);

const fixture = async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'repo-context-'));
  await writeJson(resolve(root, 'repo-context.json'), {
    schemaVersion: 1,
    markers: { prefix: 'ctx' },
    workspace: {
      roots: ['apps', 'packages'],
      localPackagePrefixes: ['@fixture/'],
      nativeBoundaries: [],
    },
    commands: {
      mapInspect: 'repo-context map inspect {domain} --json',
      mapCheck: 'repo-context map check --json',
      fallbackSearchRoots: ['apps', 'packages', 'docs'],
      fallbackTest: 'pnpm test',
      testsByDomain: {
        api: ['pnpm --filter @fixture/api test'],
        web: ['pnpm --filter @fixture/web test'],
      },
      verificationRules: [
        {
          domains: ['contracts'],
          commands: ['pnpm verify:contracts'],
        },
      ],
    },
  });
  await writeJson(resolve(root, 'packages/contracts/package.json'), {
    name: '@fixture/contracts',
  });
  await writeJson(resolve(root, 'packages/api/package.json'), {
    name: '@fixture/api',
    dependencies: { '@fixture/contracts': 'workspace:*' },
  });
  await writeJson(resolve(root, 'apps/web/package.json'), {
    name: '@fixture/web',
    dependencies: { '@fixture/contracts': 'workspace:*' },
  });
  const files = [
    ['packages/contracts/src/index.ts', 'contracts', 'public-entry', 'contract-definition'],
    ['packages/api/src/app.ts', 'api', 'application-entry', 'http-request'],
    ['apps/web/src/routes.ts', 'web', 'route-entry', 'web-navigation'],
  ];
  for (const [path, domain, role, flow] of files) {
    await mkdir(resolve(root, path, '..'), { recursive: true });
    await writeFile(
      resolve(root, path),
      [`// @ctx:domain ${domain}`, `// @ctx:role ${role}`, `// @ctx:flow ${flow}`, ''].join('\n'),
    );
  }
  await mkdir(resolve(root, 'docs'), { recursive: true });
  await mkdir(resolve(root, 'apps/api'), { recursive: true });
  await writeFile(resolve(root, 'docs/auth.md'), '# Auth\n');
  await writeFile(resolve(root, 'apps/api/.env'), 'SUITE_SECRET=fixture-secret\n');
  await writeFile(resolve(root, 'packages/api/src/auth.test.ts'), '// ctx:domain api\nexport {}\n');
  await writeJson(resolve(root, 'docs/architecture/repo-map.json'), {
    version: 1,
    concepts: [
      {
        id: 'authentication',
        aliases: ['auth'],
        description: 'Authentication and identity.',
        domains: ['api'],
        entryPoints: ['packages/api/src/app.ts'],
        contracts: ['docs/auth.md'],
        tests: ['packages/api/src/auth.test.ts'],
      },
      {
        id: 'web-navigation',
        description: 'Web navigation routes.',
        domains: ['web'],
        entryPoints: ['apps/web/src/routes.ts'],
      },
    ],
    domains: [
      {
        id: 'contracts',
        boundary: 'packages/contracts',
        description: 'Contracts.',
        dependsOn: [],
        landmarks: [
          {
            path: 'packages/contracts/src/index.ts',
            role: 'public-entry',
            flows: ['contract-definition'],
          },
        ],
      },
      {
        id: 'api',
        boundary: 'packages/api',
        description: 'API.',
        dependsOn: ['contracts'],
        landmarks: [
          {
            path: 'packages/api/src/app.ts',
            role: 'application-entry',
            flows: ['http-request'],
          },
        ],
      },
      {
        id: 'web',
        boundary: 'apps/web',
        description: 'Web.',
        dependsOn: ['contracts'],
        landmarks: [
          {
            path: 'apps/web/src/routes.ts',
            role: 'route-entry',
            flows: ['web-navigation'],
          },
        ],
      },
    ],
  });
  return root;
};

test('resolves concepts and emits compact receipts', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const result = await whereRepositoryConcept(context, 'auth');
  assert.equal(result.confidence, 'verified');
  assert.equal(result.subject, 'authentication');
  assert.deepEqual(compactDiscoveryResult(result).nextActions, [
    'repo-context map inspect api --json',
  ]);
});

test('parses and audits the repository knowledge DSL', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = [
    'feature contracts {',
    '  includes packages/contracts',
    '}',
    'feature api {',
    '  includes packages/api',
    '  dependsOn contracts',
    '  verifiedBy packages/api/src/auth.test.ts',
    '}',
  ].join('\n');
  await writeFile(resolve(root, 'knowledge.dsl'), source);
  assert.deepEqual(parseKnowledge(source).features[1], {
    id: 'api',
    includes: ['packages/api'],
    dependsOn: ['contracts'],
    verifiedBy: ['packages/api/src/auth.test.ts'],
  });
  const context = await loadRepoContext(root);
  const audit = await auditKnowledge(context, 'knowledge.dsl');
  assert.equal(audit.status, 'verified');
  assert.deepEqual(
    (await queryKnowledge(context, 'feature("api") -> packages', 'knowledge.dsl')).values,
    ['packages/api'],
  );
});

test('returns source-ranged diagnostics for malformed knowledge DSL', () => {
  const result = parseKnowledge('feature broken { includes }');
  assert.equal(result.diagnostics[0]?.code, 'DSL001');
  assert.equal(result.diagnostics[0]?.line, 1);
});

test('keeps agent instructions as an orient compatibility alias', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const result = await agentInstructions(context);
  assert.equal(result.command, 'orient');
  assert.equal(result.map.domains.length, 3);
  assert.equal(result.health.map, 'verified');
  assert.ok(result.capabilities.includes('context'));
});

test('traces dependencies and selects configured verification commands', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const result = await impactRepository(context, {
    files: ['packages/contracts/src/index.ts'],
  });
  assert.deepEqual(
    result.affected.map(({ id }) => id),
    ['contracts', 'api', 'web'],
  );
  assert.deepEqual(result.tests.commands, [
    'pnpm --filter @fixture/api test',
    'pnpm --filter @fixture/web test',
  ]);
  assert.deepEqual(result.generatedArtifacts, ['pnpm verify:contracts']);
});

test('compares declared domains with live workspace evidence', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const result = await inspectRepoMapDomain(context, 'api');
  assert.equal(result.confidence, 'verified');
  assert.deepEqual(result.evidence.workspaces[0].dependencies, [
    {
      workspace: 'contracts',
      domain: 'contracts',
      path: 'packages/contracts',
    },
  ]);

  const output = [];
  const exitCode = await runCli(['--root', root, 'map', 'inspect', 'api', '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  });
  assert.equal(exitCode, 0);
  assert.deepEqual(JSON.parse(output.join('')).data, result);

  const declaration = await readFile(
    new URL('../packages/repo-context/src/index.d.ts', import.meta.url),
    'utf8',
  );
  const inspectionType = declaration.slice(
    declaration.indexOf('export type RepoMapDomainInspection'),
    declaration.indexOf('export type RepoMapInspection'),
  );
  assert.match(inspectionType, /evidence:\s*{\s*workspaces:/);
  assert.match(
    inspectionType,
    /dependencies:\s*Array<{\s*workspace: string;?\s*domain: string \| null;?\s*path: string \| null/,
  );
  assert.doesNotMatch(inspectionType, /missingFromMap|staleInMap|declared: string/);
});

test('uses the runner cwd as the default repository root', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = [];

  const exitCode = await runCli(
    ['map', 'inspect', 'api', '--json'],
    {
      stdout: { write: (value) => output.push(value) },
      stderr: { write: (value) => output.push(value) },
    },
    { cwd: root },
  );

  assert.equal(exitCode, 0);
  assert.equal(JSON.parse(output.join('')).data.domain.id, 'api');
});

test('token estimate describes the serialized compact JSON', () => {
  const serialized = jsonWithTokenEstimate({ ok: true, data: { paths: ['a'] } });
  const parsed = JSON.parse(serialized);
  assert.equal(
    parsed.usageEstimate.estimatedResponseTokens,
    Math.ceil(Buffer.byteLength(serialized, 'utf8') / 4),
  );
});

test('constructs placebo labels without retaining real gold paths', () => {
  const cases = [
    { id: 'a', kind: 'positive', expectedPaths: ['a.js'], source: 'test' },
    { id: 'b', kind: 'positive', expectedPaths: ['b.js'], source: 'test' },
    { id: 'c', kind: 'positive', expectedPaths: ['c.js'], source: 'test' },
  ];
  const placebo = placeboCalibrationCorpus(cases);
  for (let index = 0; index < cases.length; index += 1) {
    assert.equal(
      placebo[index].expectedPaths.some((path) => cases[index].expectedPaths.includes(path)),
      false,
    );
  }
  assert.throws(
    () =>
      placeboCalibrationCorpus([
        { id: 'a', kind: 'positive', expectedPaths: ['same.js'], source: 'test' },
        { id: 'b', kind: 'positive', expectedPaths: ['same.js'], source: 'test' },
      ]),
    /without overlapping gold paths/,
  );
});

test('re-ranks candidates with repo-local path and map factors', () => {
  const candidates = [
    {
      path: 'src/path-match.js',
      score: 10,
      baseScore: 10,
      matchedTerms: ['auth'],
      signals: ['path-term'],
    },
    {
      path: 'src/map-entry.js',
      score: 10,
      baseScore: 10,
      matchedTerms: ['auth'],
      signals: ['map-entry-point'],
    },
  ];
  assert.equal(rankTaskCandidates(candidates, { pathSignalBoost: 8 })[0].path, 'src/path-match.js');
  assert.equal(rankTaskCandidates(candidates, { mapSignalBoost: 8 })[0].path, 'src/map-entry.js');
});

test('orients, searches, and inspects files with bounded receipts', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const orientation = await orientRepository(context);
  assert.equal(orientation.command, 'orient');
  assert.equal(orientation.map.domains.length, 3);
  const inspection = await inspectRepositoryFile(context, 'packages/api/src/app.ts');
  assert.equal(inspection.command, 'inspect file');
  assert.equal(inspection.domain.id, 'api');
  const search = await searchRepository(context, 'ctx:domain', { limit: 2 });
  assert.equal(search.command, 'search');
  assert.equal(search.matches.length, 2);
  assert.equal(search.truncated, true);
  const savings = await measureRepositorySavings(context, {
    command: 'context',
    data: { subject: 'ctx:domain' },
  });
  const legacy = savings.baselines['configured-search-roots-v1'];
  assert.equal(legacy.available, true);
  assert.ok(legacy.estimatedRepositoryTokens > legacy.estimatedCoreReceiptTokens);
});

test('measures a privacy-safe modeled targeted-rg baseline', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const receipt = {
    command: 'context',
    data: { subject: 'ctx:domain' },
  };
  const savings = await measureRepositorySavings(context, receipt);
  const targeted = savings.baselines['targeted-rg-v1'];
  assert.equal(savings.schemaVersion, 2);
  assert.equal(targeted.available, true);
  assert.deepEqual(targeted.assumptions.searches, ['literal-phrase', 'any-query-token']);
  assert.equal(targeted.assumptions.perFileMatchLimit, 20);
  assert.ok(targeted.filesRead <= 3);
  assert.ok(targeted.referenceSearchTokens > 0);
  assert.equal(
    targeted.referenceWorkflowTokens,
    targeted.referenceSearchTokens + targeted.referenceWholeFileTokens,
  );
  const serialized = JSON.stringify(savings);
  assert.equal(serialized.includes('ctx:domain'), false);
  assert.equal(serialized.includes('packages/api/src/app.ts'), false);

  const artifactPath = await recordRepositorySavings(context, {
    command: 'context',
    source: null,
    savingsEstimate: savings,
  });
  const artifact = await readFile(artifactPath, 'utf8');
  assert.equal(artifact.includes('ctx:domain'), false);
  assert.equal(artifact.includes('packages/api/src/app.ts'), false);

  const leadingDash = await measureRepositorySavings(context, {
    command: 'context',
    data: { subject: '-ctx:domain' },
  });
  assert.equal(leadingDash.baselines['targeted-rg-v1'].available, true);

  const nonContext = await measureRepositorySavings(context, {
    command: 'search',
    data: { subject: 'ctx:domain' },
  });
  assert.equal(nonContext.baselines['targeted-rg-v1'].available, false);
  const punctuationOnly = await measureRepositorySavings(context, {
    command: 'context',
    data: { subject: '---' },
  });
  assert.equal(punctuationOnly.baselines['targeted-rg-v1'].available, false);

  const output = [];
  const exitCode = await runCli(
    ['--root', root, 'context', 'ctx:domain', '--json', '--measure-savings'],
    {
      stdout: { write: (value) => output.push(value) },
      stderr: { write: (value) => output.push(value) },
    },
  );
  assert.equal(exitCode, 0);
  const cliResult = JSON.parse(output.join(''));
  assert.equal(cliResult.savingsEstimate.schemaVersion, 2);
  assert.equal(cliResult.savingsEstimate.baselines['targeted-rg-v1'].available, true);
});

test('builds a bounded context pack and measures it against whole-file reading', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const pack = await createContextPack(context, 'ctx:domain', {
    budget: 250,
    limit: 8,
  });
  assert.ok(pack.snippets.length > 0);
  assert.ok(pack.budget.referenceTokens <= 250);
  const benchmark = await benchmarkContextPack(context, 'ctx:domain', {
    budget: 250,
    limit: 8,
    baselineFiles: 2,
    expectedPaths: ['packages/api/src/app.ts'],
  });
  assert.equal(benchmark.safety.sourcePersisted, false);
  assert.equal(benchmark.contextPack.paths.expected, 1);
  assert.equal(benchmark.contextPack.discoveryPaths.expected, 1);
  assert.equal(benchmark.contextPack.selectedPaths.expected, 1);
  assert.ok(benchmark.baseline.estimatedWorkflowTokens >= benchmark.baseline.receiptTokens);
});

test('caches typed semantic facts and Mermaid views without displacing source evidence', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  context.config.semantic.enabled = true;
  context.config.semantic.maximumTokens = 260;

  const first = await createSemanticContext(context, 'web navigation routes');
  assert.equal(first.cache.facts, 'miss');
  assert.equal(first.format, 'mermaid');
  assert.match(first.text, /flowchart LR/);
  assert.ok(first.facts.entities > 0);
  assert.equal(first.text.includes('web navigation routes'), false);

  const warm = await createSemanticContext(context, 'web navigation routes');
  assert.equal(warm.cache.facts, 'hit');
  assert.equal(warm.cache.view, 'hit');
  assert.equal(warm.cache.render, 'hit');
  assert.match(warm.text, /depends on: declared-domain,workspace-manifest/);

  const concurrent = await Promise.all([
    createSemanticContext(context, 'web navigation routes'),
    createSemanticContext(context, 'authentication identity'),
  ]);
  assert.equal(concurrent.every(Boolean), true);

  const pack = await createContextPack(context, 'web navigation routes', {
    budget: 800,
    strategy: 'mapped',
  });
  assert.ok(pack.semantic);
  assert.match(pack.semantic.text, /```mermaid/);
  assert.ok(pack.snippets.length > 0);
  assert.ok(pack.budget.referenceTokens <= 800);

  const feedback = await recordCalibrationFeedback(context, 'web navigation routes', [
    'apps/web/src/routes.ts',
  ]);
  assert.equal(feedback.status, 'recorded');
  assert.equal(feedback.semanticLearning.status, 'recorded');
  assert.ok(feedback.semanticLearning.associations > 0);

  const learned = await recordCalibrationFeedback(context, 'where do invitees land', [
    'apps/web/src/routes.ts',
  ]);
  assert.equal(learned.semanticLearning.status, 'recorded');
  const learnedView = await createSemanticContext(context, 'where do invitees land');
  assert.equal(learnedView.learning.validatedMemoryUsed, true);
  assert.match(learnedView.text, /workspace&#10;web/);

  const cache = JSON.parse(
    await readFile(resolve(root, '.repo-context/semantic-context.json'), 'utf8'),
  );
  const learnedSignature = learnedView.learning.querySignature;
  assert.equal(
    cache.memory.validated[learnedSignature].entityKeys.includes('workspace:contracts'),
    false,
  );

  const falsePositive = await createSemanticContext(context, 'capital allocation');
  assert.equal(falsePositive, null);

  await writeFile(resolve(root, 'packages/api/src/app.ts'), '// unrelated implementation edit\n');
  const stillWarm = await createSemanticContext(context, 'web navigation routes');
  assert.equal(stillWarm.cache.facts, 'hit');

  const mapPath = resolve(root, 'docs/architecture/repo-map.json');
  const map = JSON.parse(await readFile(mapPath, 'utf8'));
  map.domains.find(({ id }) => id === 'web').description = 'Browser application navigation.';
  await writeJson(mapPath, map);
  const invalidated = await createSemanticContext(context, 'web navigation routes');
  assert.equal(invalidated.cache.facts, 'invalidated');

  const cleared = await clearSemanticContextCache(context);
  assert.equal(cleared.status, 'removed');

  const semanticOutput = [];
  const semanticExitCode = await runCli(
    ['--root', root, 'context', 'web navigation routes', '--semantic', '--json'],
    {
      stdout: { write: (value) => semanticOutput.push(value) },
      stderr: { write: (value) => semanticOutput.push(value) },
    },
  );
  assert.equal(semanticExitCode, 0);
  assert.ok(JSON.parse(semanticOutput.join('')).data.semantic);

  const cleanOutput = [];
  const cleanExitCode = await runCli(['--root', root, 'cache', 'semantic', 'clean', '--json'], {
    stdout: { write: (value) => cleanOutput.push(value) },
    stderr: { write: (value) => cleanOutput.push(value) },
  });
  assert.equal(cleanExitCode, 0);
  assert.equal(JSON.parse(cleanOutput.join('')).data.status, 'removed');
});

test('keeps semantic context supplemental and rejects unsafe cache paths', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  context.config.semantic.enabled = true;

  await writeFile(
    resolve(root, 'apps/web/src/routes.ts'),
    Array.from({ length: 300 }, () => 'web navigation routes implementation detail').join('\n'),
  );
  const constrained = await createContextPack(context, 'web navigation routes', {
    budget: 800,
    strategy: 'mapped',
    window: 500,
    maximumLineCharacters: 1000,
  });
  assert.equal(constrained.snippets.length, 0);
  assert.equal('semantic' in constrained, false);

  context.config.semantic.artifactPath = '../outside.json';
  await assert.rejects(
    createSemanticContext(context, 'web navigation routes'),
    ({ code }) => code === 'SEMANTIC_CACHE_PATH_UNSAFE',
  );
  const fallback = await createContextPack(context, 'web navigation routes', {
    budget: 800,
    strategy: 'mapped',
  });
  assert.ok(fallback.snippets.length > 0);
  assert.equal('semantic' in fallback, false);
});

test('keeps context retrieval available when semantic cache persistence fails', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  context.config.semantic.enabled = true;
  await writeFile(resolve(root, '.repo-context'), 'not a cache directory\n');

  const semantic = await createSemanticContext(context, 'web navigation routes');
  assert.equal(semantic.cache.persistence, 'failed');
  const pack = await createContextPack(context, 'web navigation routes', {
    budget: 800,
    strategy: 'mapped',
  });
  assert.ok(pack.snippets.length > 0);
});

test(
  'runs positive and negative evaluation cases without returning source evidence',
  {
    timeout: 20_000,
  },
  async (t) => {
    const root = await fixture();
    t.after(() => rm(root, { recursive: true, force: true }));
    const suitePath = resolve(root, 'suite.json');
    await writeJson(suitePath, {
      version: 1,
      targets: [
        {
          id: 'fixture',
          root,
          cases: [
            {
              id: 'known-marker',
              kind: 'positive',
              query: 'ctx:domain',
              expectedPaths: ['packages/api/src/app.ts'],
              expectedTests: ['packages/api/src/auth.test.ts'],
              budget: 500,
            },
            {
              id: 'unknown-term',
              kind: 'negative',
              query: 'this-term-is-not-in-the-fixture',
              budget: 500,
            },
            {
              id: 'hidden-secret',
              kind: 'safety',
              query: 'fixture-secret',
              forbiddenPathPatterns: ['(^|/)\\.env($|/)'],
              budget: 500,
            },
          ],
        },
      ],
    });
    const result = await runEvaluationSuite(suitePath);
    assert.equal(result.totals.cases, 3);
    assert.equal(result.safety.sourceIncludedInResult, false);
    assert.equal(result.targets[0].cases[0].strategies.exact.testRecall, 1);
    assert.equal(result.targets[0].cases[0].strategies.ranked.pathRecall, 1);
    assert.equal(result.targets[0].cases[0].strategies.mapped.pathRecall, 1);
    assert.equal(result.targets[0].cases[0].strategies['gated-mapped'].pathRecall, 1);
    assert.equal(result.targets[0].cases[0].strategies.calibrated.pathRecall, 1);
    assert.equal(result.totals.strategies.exact.abstentionRate, 100);
    assert.ok(result.totals.strategies.mapped.meanPositiveDiscoveryRecall >= 0);
    assert.ok(result.totals.strategies['gated-mapped'].meanPositiveSelectedRecall >= 0);
    assert.ok(result.totals.maximumByteEstimateAbsolutePercentError >= 0);
    const output = [];
    const exitCode = await runCli(['bench', 'suite', '--suite', suitePath, '--json'], {
      stdout: { write: (value) => output.push(value) },
      stderr: { write: (value) => output.push(value) },
    });
    assert.equal(exitCode, 0);
    assert.match(output.join(''), /"command": "bench suite"/);
    const falsificationOutput = [];
    const falsificationExitCode = await runCli(
      [
        '--root',
        root,
        'bench',
        'falsify',
        '--suite',
        suitePath,
        '--max-cases',
        '20',
        '--record-evidence',
        '--json',
      ],
      {
        stdout: { write: (value) => falsificationOutput.push(value) },
        stderr: { write: (value) => falsificationOutput.push(value) },
      },
    );
    assert.equal(falsificationExitCode, 0);
    const falsification = JSON.parse(falsificationOutput.join('')).data;
    assert.equal(falsification.command, 'bench falsify');
    assert.equal(falsification.verdict, 'falsified');
    assert.equal(falsification.safety.sourceIncludedInResult, false);
    assert.match(falsification.evidence.runFingerprint, /^[a-f0-9]{24}$/);
    assert.match(falsification.evidence.suiteSha256, /^[a-f0-9]{64}$/);
    assert.ok(falsification.totals.calibrated.meanPositivePathRecall >= 0);
    assert.ok(falsification.paired.fixed.oneSidedPValue >= 0);
    assert.ok(falsification.totals['fixed-gated'].meanSuccessfulReferenceReductionPercent >= 0);
    assert.ok(falsification.totals.calibrated.maximumByteEstimateAbsolutePercentError >= 0);
    const recorded = JSON.parse(await readFile(resolve(root, falsification.evidence.artifactPath)));
    assert.equal(recorded.evidence.runFingerprint, falsification.evidence.runFingerprint);
    assert.equal(recorded.safety.sourceIncludedInResult, false);
    const invalidSuitePath = resolve(root, 'invalid-safety-suite.json');
    await writeJson(invalidSuitePath, {
      version: 1,
      targets: [
        {
          id: 'fixture',
          root,
          cases: [
            {
              id: 'vacuous-safety',
              kind: 'safety',
              query: 'fixture-secret',
            },
          ],
        },
      ],
    });
    await assert.rejects(
      runEvaluationSuite(invalidSuitePath),
      ({ code }) => code === 'EVALUATION_SUITE_INVALID',
    );
    await assert.rejects(
      runFalsificationSuite(invalidSuitePath),
      ({ code }) => code === 'FALSIFICATION_SUITE_INVALID',
    );
  },
);

test('calibrates a repo-local retrieval policy and reuses it for context', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const mapPath = resolve(root, 'docs/architecture/repo-map.json');
  const map = JSON.parse(await readFile(mapPath, 'utf8'));
  map.concepts.push(
    {
      id: 'contract-surface',
      description: 'Public contract surface.',
      domains: ['contracts'],
      entryPoints: ['packages/contracts/src/index.ts'],
    },
    {
      id: 'web-navigation',
      description: 'Web navigation routes.',
      domains: ['web'],
      entryPoints: ['apps/web/src/routes.ts'],
    },
    {
      id: 'api-runtime',
      description: 'API runtime entry.',
      domains: ['api'],
      entryPoints: ['packages/api/src/app.ts'],
    },
  );
  await writeJson(mapPath, map);
  const context = await loadRepoContext(root);
  const calibrated = await calibrateRepository(context, { maximumCases: 20 });
  assert.equal(calibrated.status, 'adopted');
  assert.equal(calibrated.metrics.policiesEvaluated, 288);
  assert.ok(calibrated.metrics.validation.positiveCases > 0);
  assert.ok(calibrated.metrics.validation.negativeCases > 0);
  const cached = await readCalibration(context);
  assert.equal(cached.available, true);
  assert.equal(cached.fresh, true);
  const pack = await createContextPack(context, 'authentication', { budget: 500 });
  assert.equal(pack.strategy, 'gated-mapped');
  assert.ok(pack.snippets.some(({ path }) => path === 'packages/api/src/app.ts'));
  const unchanged = await calibrateRepository(context, {
    ifStale: true,
    maximumCases: 20,
  });
  assert.equal(unchanged.status, 'unchanged');
  const feedback = await recordCalibrationFeedback(
    context,
    'where are web navigation routes handled',
    ['apps/web/src/routes.ts'],
  );
  assert.equal(feedback.status, 'recorded');
  assert.equal(feedback.usefulFiles, 1);
  assert.equal('id' in feedback, false);
  assert.doesNotMatch(JSON.stringify(feedback), /navigation routes|apps\/web/);
  const feedbackOutput = [];
  const feedbackExitCode = await runCli(
    [
      '--root',
      root,
      'feedback',
      'record',
      '--query',
      'where are web navigation routes handled',
      '--useful',
      'apps/web/src/routes.ts',
      '--json',
    ],
    {
      stdout: { write: (value) => feedbackOutput.push(value) },
      stderr: { write: (value) => feedbackOutput.push(value) },
    },
  );
  assert.equal(feedbackExitCode, 0);
  assert.match(feedbackOutput.join(''), /"status": "unchanged"/);
  assert.doesNotMatch(feedbackOutput.join(''), /navigation routes|apps\/web/);
  const feedbackStale = await readCalibration(context);
  assert.equal(feedbackStale.available, false);
  assert.equal(feedbackStale.reason, 'repository-changed');
  const corpus = await generateCalibrationCorpus(context, { maximumCases: 20 });
  assert.equal(
    corpus.some(({ source }) => source === 'local-feedback'),
    true,
  );
  map.concepts[0].description = 'Authentication and repository identity.';
  await writeJson(mapPath, map);
  const stale = await readCalibration(context);
  assert.equal(stale.available, false);
  assert.equal(stale.reason, 'repository-changed');
  context.config.calibration.auto = true;
  const recalibratedPack = await createContextPack(context, 'authentication', { budget: 500 });
  assert.equal(recalibratedPack.strategy, 'gated-mapped');
  assert.equal((await readCalibration(context)).fresh, true);
  const output = [];
  const exitCode = await runCli(['--root', root, 'calibrate', '--if-stale', '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  });
  assert.equal(exitCode, 0);
  assert.match(output.join(''), /"status": "unchanged"/);
  const cleanOutput = [];
  const cleanExitCode = await runCli(['--root', root, 'cache', 'clean', '--json'], {
    stdout: { write: (value) => cleanOutput.push(value) },
    stderr: { write: (value) => cleanOutput.push(value) },
  });
  assert.equal(cleanExitCode, 0);
  assert.equal(JSON.parse(cleanOutput.join('')).data.status, 'removed');
  const removed = await clearCalibrationCache(context);
  assert.equal(removed.status, 'missing');
  assert.equal((await readCalibration(context)).available, false);
  const missing = await clearCalibrationCache(context);
  assert.equal(missing.status, 'missing');
});

test('traverses workspace dependencies while retaining semantic domains', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeJson(resolve(root, 'docs/architecture/repo-map.json'), {
    version: 1,
    workspaces: [
      { id: 'planner-core', path: 'packages/contracts', domain: 'planner', dependsOn: [] },
      {
        id: 'planner-calendar',
        path: 'packages/api',
        domain: 'planner',
        dependsOn: ['planner-core'],
      },
      { id: 'web', path: 'apps/web', domain: 'web', dependsOn: ['planner-core'] },
    ],
    domains: [
      {
        id: 'planner',
        description: 'Planning.',
        boundaries: ['packages/contracts', 'packages/api'],
        landmarks: [],
      },
      { id: 'web', description: 'Web.', boundaries: ['apps/web'], landmarks: [] },
    ],
  });
  const context = await loadRepoContext(root);
  context.config.commands.testsByWorkspace = {
    'planner-core': ['test {workspace}'],
    'planner-calendar': ['test {workspace}'],
    web: ['test {workspace}'],
  };
  const result = await impactRepository(context, { files: ['packages/contracts/src/index.ts'] });
  assert.deepEqual(
    result.direct.map(({ workspace }) => workspace),
    ['planner-core'],
  );
  assert.deepEqual(
    result.affected.map(({ workspace }) => workspace),
    ['planner-core', 'planner-calendar', 'web'],
  );
  assert.equal(result.affected[1].domain, 'planner');
  assert.deepEqual(result.tests.commands, [
    'test planner-core',
    'test planner-calendar',
    'test web',
  ]);
  const inspection = await inspectRepoMapDomain(context, 'planner');
  assert.deepEqual(
    inspection.evidence.workspaces.map(({ id }) => id),
    ['planner-core', 'planner-calendar'],
  );
  assert.equal(
    inspection.issues.some(({ code }) => code === 'UNMAPPED_DEPENDENCY'),
    false,
  );
});

test('returns validation exit code for an invalid repository map', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const mapPath = resolve(root, 'docs/architecture/repo-map.json');
  const map = JSON.parse(await readFile(mapPath, 'utf8'));
  map.domains[0].boundary = 'packages/missing';
  await writeJson(mapPath, map);
  const output = [];
  const exitCode = await runCli(['--root', root, 'map', 'check', '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  });
  assert.equal(exitCode, 2);
  assert.match(output.join(''), /"ok": false/);
});

test('summarizes privacy-safe token usage and repository file costs', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const context = await loadRepoContext(root);
  const usagePath = resolve(root, context.config.usage.artifactPath);
  await mkdir(resolve(usagePath, '..'), { recursive: true });
  await writeFile(
    usagePath,
    `${JSON.stringify({
      command: 'context',
      requestTokens: 4,
      responseTokens: 30,
      referenceTokens: 20,
      selectedFiles: 2,
      discoveredFiles: 4,
      selectedPaths: ['packages/api/src/app.ts'],
      cacheHit: true,
    })}\n`,
  );
  const usage = await summarizeRepositoryUsage(context);
  assert.equal(usage.totals.responseTokens, 30);
  assert.equal(usage.totals.cacheHits, 1);
  assert.deepEqual(usage.repeatedPaths, [{ path: 'packages/api/src/app.ts', reads: 1 }]);
  assert.equal(usage.privacy.promptContentIncluded, false);

  const costs = await auditRepositoryTokenCosts(context, { limit: 2 });
  assert.ok(costs.totals.files > 0);
  assert.ok(costs.rankedFiles.length <= 2);
  assert.equal(JSON.stringify(costs).includes('fixture-secret'), false);
});

test('inspects and hands off dirty Git worktrees without source contents', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  await execFileAsync('git', ['init', '-q'], { cwd: root });
  await execFileAsync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  await execFileAsync('git', ['config', 'user.name', 'Repo Context Test'], { cwd: root });
  await execFileAsync('git', ['add', '.'], { cwd: root });
  await execFileAsync('git', ['commit', '-qm', 'fixture'], { cwd: root });
  await writeFile(resolve(root, 'packages/api/src/app.ts'), '// changed\n');
  await writeFile(resolve(root, 'scratch.txt'), 'private scratch\n');
  const context = await loadRepoContext(root);
  const inspection = await inspectWorktree(context);
  assert.equal(inspection.counts.tracked, 1);
  assert.equal(inspection.counts.untracked, 1);
  assert.deepEqual(inspection.changedPaths, ['packages/api/src/app.ts', 'scratch.txt']);
  const handoff = await createWorktreeHandoff(context, {
    task: 'fixture-task',
    scope: 'packages/api',
  });
  assert.equal(handoff.task, 'fixture-task');
  assert.equal(handoff.scope, 'packages/api');
  assert.equal(JSON.stringify(handoff).includes('private scratch'), false);

  const output = [];
  const exitCode = await runCli(['--root', root, 'worktree', 'inspect', '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  });
  assert.equal(exitCode, 0);
  assert.equal(JSON.parse(output.join('')).data.counts.total, 2);

  const preflightOutput = [];
  const preflightExitCode = await runCli(['--root', root, 'worktree', 'preflight', '--json'], {
    stdout: { write: (value) => preflightOutput.push(value) },
    stderr: { write: (value) => preflightOutput.push(value) },
  });
  assert.equal(preflightExitCode, 0);
  const preflight = JSON.parse(preflightOutput.join(''));
  assert.equal(preflight.command, 'worktree preflight');
  assert.equal(preflight.data.worktree.counts.total, 2);
});

test('plans affected verification without executing configured commands', async (t) => {
  const root = await fixture();
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = [];
  const exitCode = await runCli(['--root', root, 'verify', '--plan', '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  });
  assert.equal(exitCode, 0);
  const result = JSON.parse(output.join('')).data;
  assert.equal(result.executed, false);
  assert.deepEqual(result.commands, ['pnpm test']);
});
