import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'

import {
  compactDiscoveryResult,
  agentInstructions,
  impactRepository,
  inspectRepositoryFile,
  inspectRepoMapDomain,
  jsonWithTokenEstimate,
  loadRepoContext,
  measureRepositorySavings,
  orientRepository,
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
  await writeFile(resolve(root, 'docs/auth.md'), '# Auth\n')
  await writeFile(resolve(root, 'packages/api/src/auth.test.ts'), 'export {}\n')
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
  assert.deepEqual(result.evidence.dependencies.discovered, ['contracts'])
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
  const result = await impactRepository(context, { files: ['packages/contracts/src/index.ts'] })
  assert.deepEqual(result.direct.map(({ workspace }) => workspace), ['planner-core'])
  assert.deepEqual(result.affected.map(({ workspace }) => workspace), [
    'planner-core', 'planner-calendar', 'web',
  ])
  assert.equal(result.affected[1].domain, 'planner')
})
