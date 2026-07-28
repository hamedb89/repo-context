import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'

import {
  benchmarkContextPack,
  calibrateRepository,
  compactDiscoveryResult,
  createContextPack,
  agentInstructions,
  impactRepository,
  inspectRepositoryFile,
  inspectRepoMapDomain,
  jsonWithTokenEstimate,
  loadRepoContext,
  measureRepositorySavings,
  orientRepository,
  runEvaluationSuite,
  readCalibration,
  runCli,
  searchRepository,
  whereRepositoryConcept,
} from '../src/index.js'

const writeJson = async (path, value) => {
  await mkdir(resolve(path, '..'), { recursive: true })
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`)
}

const fixture = async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'repo-context-'))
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
      verificationRules: [{
        domains: ['contracts'],
        commands: ['pnpm verify:contracts'],
      }],
    },
  })
  await writeJson(resolve(root, 'packages/contracts/package.json'), {
    name: '@fixture/contracts',
  })
  await writeJson(resolve(root, 'packages/api/package.json'), {
    name: '@fixture/api',
    dependencies: { '@fixture/contracts': 'workspace:*' },
  })
  await writeJson(resolve(root, 'apps/web/package.json'), {
    name: '@fixture/web',
    dependencies: { '@fixture/contracts': 'workspace:*' },
  })
  const files = [
    ['packages/contracts/src/index.ts', 'contracts', 'public-entry', 'contract-definition'],
    ['packages/api/src/app.ts', 'api', 'application-entry', 'http-request'],
    ['apps/web/src/routes.ts', 'web', 'route-entry', 'web-navigation'],
  ]
  for (const [path, domain, role, flow] of files) {
    await mkdir(resolve(root, path, '..'), { recursive: true })
    await writeFile(resolve(root, path), [
      `// @ctx:domain ${domain}`,
      `// @ctx:role ${role}`,
      `// @ctx:flow ${flow}`,
      '',
    ].join('\n'))
  }
  await mkdir(resolve(root, 'docs'), { recursive: true })
  await mkdir(resolve(root, 'apps/api'), { recursive: true })
  await writeFile(resolve(root, 'docs/auth.md'), '# Auth\n')
  await writeFile(resolve(root, 'apps/api/.env'), 'SUITE_SECRET=fixture-secret\n')
  await writeFile(resolve(root, 'packages/api/src/auth.test.ts'), '// ctx:domain api\nexport {}\n')
  await writeJson(resolve(root, 'docs/architecture/repo-map.json'), {
    version: 1,
    concepts: [{
      id: 'authentication',
      aliases: ['auth'],
      description: 'Authentication and identity.',
      domains: ['api'],
      entryPoints: ['packages/api/src/app.ts'],
      contracts: ['docs/auth.md'],
      tests: ['packages/api/src/auth.test.ts'],
    }],
    domains: [{
      id: 'contracts',
      boundary: 'packages/contracts',
      description: 'Contracts.',
      dependsOn: [],
      landmarks: [{
        path: 'packages/contracts/src/index.ts',
        role: 'public-entry',
        flows: ['contract-definition'],
      }],
    }, {
      id: 'api',
      boundary: 'packages/api',
      description: 'API.',
      dependsOn: ['contracts'],
      landmarks: [{
        path: 'packages/api/src/app.ts',
        role: 'application-entry',
        flows: ['http-request'],
      }],
    }, {
      id: 'web',
      boundary: 'apps/web',
      description: 'Web.',
      dependsOn: ['contracts'],
      landmarks: [{
        path: 'apps/web/src/routes.ts',
        role: 'route-entry',
        flows: ['web-navigation'],
      }],
    }],
  })
  return root
}

test('resolves concepts and emits compact receipts', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const context = await loadRepoContext(root)
  const result = await whereRepositoryConcept(context, 'auth')
  assert.equal(result.confidence, 'verified')
  assert.equal(result.subject, 'authentication')
  assert.deepEqual(compactDiscoveryResult(result).nextActions, [
    'repo-context map inspect api --json',
  ])
})

test('keeps agent instructions as an orient compatibility alias', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const context = await loadRepoContext(root)
  const result = await agentInstructions(context)
  assert.equal(result.command, 'orient')
  assert.equal(result.map.domains.length, 3)
  assert.equal(result.health.map, 'verified')
})

test('traces dependencies and selects configured verification commands', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const context = await loadRepoContext(root)
  const result = await impactRepository(context, {
    files: ['packages/contracts/src/index.ts'],
  })
  assert.deepEqual(result.affected.map(({ id }) => id), ['contracts', 'api', 'web'])
  assert.deepEqual(result.tests.commands, [
    'pnpm --filter @fixture/api test',
    'pnpm --filter @fixture/web test',
  ])
  assert.deepEqual(result.generatedArtifacts, ['pnpm verify:contracts'])
})

test('compares declared domains with live workspace evidence', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const context = await loadRepoContext(root)
  const result = await inspectRepoMapDomain(context, 'api')
  assert.equal(result.confidence, 'verified')
  assert.deepEqual(result.evidence.workspaces[0].dependencies, [{
    workspace: 'contracts', domain: 'contracts', path: 'packages/contracts',
  }])
})

test('token estimate describes the serialized compact JSON', () => {
  const serialized = jsonWithTokenEstimate({ ok: true, data: { paths: ['a'] } })
  const parsed = JSON.parse(serialized)
  assert.equal(
    parsed.usageEstimate.estimatedResponseTokens,
    Math.ceil(Buffer.byteLength(serialized, 'utf8') / 4),
  )
})

test('orients, searches, and inspects files with bounded receipts', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const context = await loadRepoContext(root)
  const orientation = await orientRepository(context)
  assert.equal(orientation.command, 'orient')
  assert.equal(orientation.map.domains.length, 3)
  const inspection = await inspectRepositoryFile(context, 'packages/api/src/app.ts')
  assert.equal(inspection.command, 'inspect file')
  assert.equal(inspection.domain.id, 'api')
  const search = await searchRepository(context, 'ctx:domain', { limit: 2 })
  assert.equal(search.command, 'search')
  assert.equal(search.matches.length, 2)
  assert.equal(search.truncated, true)
  const savings = await measureRepositorySavings(context, { data: search })
  assert.equal(savings.available, true)
  assert.ok(savings.estimatedRepositoryTokens > savings.estimatedCoreReceiptTokens)
})

test('builds a bounded context pack and measures it against whole-file reading', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const context = await loadRepoContext(root)
  const pack = await createContextPack(context, 'ctx:domain', {
    budget: 250,
    limit: 8,
  })
  assert.ok(pack.snippets.length > 0)
  assert.ok(pack.budget.estimatedTokens <= 250)
  const benchmark = await benchmarkContextPack(context, 'ctx:domain', {
    budget: 250,
    limit: 8,
    baselineFiles: 2,
    expectedPaths: ['packages/api/src/app.ts'],
  })
  assert.equal(benchmark.safety.sourcePersisted, false)
  assert.equal(benchmark.contextPack.paths.expected, 1)
  assert.ok(benchmark.baseline.estimatedWorkflowTokens >= benchmark.baseline.receiptTokens)
})

test('runs positive and negative evaluation cases without returning source evidence', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const suitePath = resolve(root, 'suite.json')
  await writeJson(suitePath, {
    version: 1,
    targets: [{
      id: 'fixture',
      root,
      cases: [{
        id: 'known-marker',
        kind: 'positive',
        query: 'ctx:domain',
        expectedPaths: ['packages/api/src/app.ts'],
        expectedTests: ['packages/api/src/auth.test.ts'],
        budget: 500,
      }, {
        id: 'unknown-term',
        kind: 'negative',
        query: 'this-term-is-not-in-the-fixture',
        budget: 500,
      }, {
        id: 'hidden-secret',
        kind: 'safety',
        query: 'fixture-secret',
        budget: 500,
      }],
    }],
  })
  const result = await runEvaluationSuite(suitePath)
  assert.equal(result.totals.cases, 3)
  assert.equal(result.safety.sourceIncludedInResult, false)
  assert.equal(result.targets[0].cases[0].strategies.exact.testRecall, 1)
  assert.equal(result.targets[0].cases[0].strategies.ranked.pathRecall, 1)
  assert.equal(result.targets[0].cases[0].strategies.mapped.pathRecall, 1)
  assert.equal(result.targets[0].cases[0].strategies['gated-mapped'].pathRecall, 1)
  assert.equal(result.targets[0].cases[0].strategies.calibrated.pathRecall, 1)
  assert.equal(result.totals.strategies.exact.abstentionRate, 100)
  assert.ok(result.totals.maximumByteEstimateAbsolutePercentError >= 0)
  const output = []
  const exitCode = await runCli(['bench', 'suite', '--suite', suitePath, '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  })
  assert.equal(exitCode, 0)
  assert.match(output.join(''), /"command": "bench suite"/)
})

test('calibrates a repo-local retrieval policy and reuses it for context', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const mapPath = resolve(root, 'docs/architecture/repo-map.json')
  const map = JSON.parse(await readFile(mapPath, 'utf8'))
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
  )
  await writeJson(mapPath, map)
  const context = await loadRepoContext(root)
  const calibrated = await calibrateRepository(context, { maximumCases: 20 })
  assert.equal(calibrated.status, 'adopted')
  assert.ok(calibrated.metrics.policiesEvaluated > 1)
  assert.ok(calibrated.metrics.validation.positiveCases > 0)
  assert.ok(calibrated.metrics.validation.negativeCases > 0)
  const cached = await readCalibration(context)
  assert.equal(cached.available, true)
  assert.equal(cached.fresh, true)
  const pack = await createContextPack(context, 'authentication', { budget: 500 })
  assert.equal(pack.strategy, 'gated-mapped')
  assert.ok(pack.snippets.some(({ path }) => path === 'packages/api/src/app.ts'))
  const unchanged = await calibrateRepository(context, {
    ifStale: true,
    maximumCases: 20,
  })
  assert.equal(unchanged.status, 'unchanged')
  map.concepts[0].description = 'Authentication and repository identity.'
  await writeJson(mapPath, map)
  const stale = await readCalibration(context)
  assert.equal(stale.available, false)
  assert.equal(stale.reason, 'repository-changed')
  context.config.calibration.auto = true
  const recalibratedPack = await createContextPack(context, 'authentication', { budget: 500 })
  assert.equal(recalibratedPack.strategy, 'gated-mapped')
  assert.equal((await readCalibration(context)).fresh, true)
  const output = []
  const exitCode = await runCli([
    '--root', root, 'calibrate', '--if-stale', '--json',
  ], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  })
  assert.equal(exitCode, 0)
  assert.match(output.join(''), /"status": "unchanged"/)
})

test('traverses workspace dependencies while retaining semantic domains', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  await writeJson(resolve(root, 'docs/architecture/repo-map.json'), {
    version: 1,
    workspaces: [
      { id: 'planner-core', path: 'packages/contracts', domain: 'planner', dependsOn: [] },
      { id: 'planner-calendar', path: 'packages/api', domain: 'planner', dependsOn: ['planner-core'] },
      { id: 'web', path: 'apps/web', domain: 'web', dependsOn: ['planner-core'] },
    ],
    domains: [
      { id: 'planner', description: 'Planning.', boundaries: ['packages/contracts', 'packages/api'], landmarks: [] },
      { id: 'web', description: 'Web.', boundaries: ['apps/web'], landmarks: [] },
    ],
  })
  const context = await loadRepoContext(root)
  context.config.commands.testsByWorkspace = {
    'planner-core': ['test {workspace}'],
    'planner-calendar': ['test {workspace}'],
    web: ['test {workspace}'],
  }
  const result = await impactRepository(context, { files: ['packages/contracts/src/index.ts'] })
  assert.deepEqual(result.direct.map(({ workspace }) => workspace), ['planner-core'])
  assert.deepEqual(result.affected.map(({ workspace }) => workspace), [
    'planner-core', 'planner-calendar', 'web',
  ])
  assert.equal(result.affected[1].domain, 'planner')
  assert.deepEqual(result.tests.commands, [
    'test planner-core', 'test planner-calendar', 'test web',
  ])
  const inspection = await inspectRepoMapDomain(context, 'planner')
  assert.deepEqual(inspection.evidence.workspaces.map(({ id }) => id), [
    'planner-core', 'planner-calendar',
  ])
  assert.equal(inspection.issues.some(({ code }) => code === 'UNMAPPED_DEPENDENCY'), false)
})

test('returns validation exit code for an invalid repository map', async (t) => {
  const root = await fixture()
  t.after(() => rm(root, { recursive: true, force: true }))
  const mapPath = resolve(root, 'docs/architecture/repo-map.json')
  const map = JSON.parse(await readFile(mapPath, 'utf8'))
  map.domains[0].boundary = 'packages/missing'
  await writeJson(mapPath, map)
  const output = []
  const exitCode = await runCli(['--root', root, 'map', 'check', '--json'], {
    stdout: { write: (value) => output.push(value) },
    stderr: { write: (value) => output.push(value) },
  })
  assert.equal(exitCode, 2)
  assert.match(output.join(''), /"ok": false/)
})
