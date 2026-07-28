// @repo:domain core
// @repo:role discovery-engine
// @repo:flow repository-discovery

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import { RepoContextError } from './errors.js'
import {
  discoverWorkspaceBoundaries,
  inspectRepoMapDomain,
  readRepoMap,
} from './repo-map.js'

const execFileAsync = promisify(execFile)
const normalizeConcept = (value) =>
  value.trim().toLowerCase().replace(/[_\s]+/g, '-')
const shellQuote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`

const pathExists = async (path) => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const gitOutput = async (context, args) => {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: context.rootDirectory,
      maxBuffer: 20 * 1024 * 1024,
    })
    return stdout.trim()
  } catch {
    return ''
  }
}

const gitPathspec = (context) =>
  context.config.source.ignoredPaths.flatMap((path) => [`:(exclude)${path}`])

export const repositorySourceState = async (context) => {
  const excluded = gitPathspec(context)
  const [commit, rawDiff, trackedOutput, untrackedOutput] = await Promise.all([
    gitOutput(context, ['rev-parse', 'HEAD']),
    gitOutput(context, ['diff', '--raw', 'HEAD', '--', '.', ...excluded]),
    gitOutput(context, ['diff', '--name-only', 'HEAD', '--', '.', ...excluded]),
    gitOutput(context, ['ls-files', '--others', '--exclude-standard']),
  ])
  const ignored = new Set(context.config.source.ignoredPaths)
  const tracked = trackedOutput.split('\n').filter(Boolean)
  const untracked = untrackedOutput
    .split('\n')
    .filter((path) => path && !ignored.has(path))
  const contentPaths = [...new Set([...tracked, ...untracked])].sort()
  const fingerprint = createHash('sha256').update(rawDiff)
  for (const contentPath of contentPaths) {
    fingerprint.update(contentPath)
    try {
      fingerprint.update(await readFile(resolve(context.rootDirectory, contentPath)))
    } catch {
      fingerprint.update('[missing]')
    }
  }
  return {
    commit: commit || null,
    dirty: rawDiff.length > 0 || untracked.length > 0,
    dirtyFingerprint: fingerprint.digest('hex').slice(0, 16),
  }
}

const resultEnvelope = async (context, command, subject, payload) => ({
  schemaVersion: 1,
  command,
  subject,
  source: await repositorySourceState(context),
  ...payload,
})

export const orientRepository = async (context) => {
  const [map, boundaries, source] = await Promise.all([
    readRepoMap(context),
    discoverWorkspaceBoundaries(context),
    repositorySourceState(context),
  ])
  return {
    schemaVersion: 1,
    command: 'orient',
    subject: 'repository',
    source,
    confidence: boundaries.length > 0 ? 'verified' : 'advisory',
    summary: `${map.domains.length} mapped domain(s), ${boundaries.length} workspace boundary/boundaries.`,
    workspace: {
      roots: context.config.workspace.roots,
      boundaries,
    },
    map: {
      path: context.config.mapPath,
      domains: map.domains.map(({ id, boundary, description }) => ({
        id,
        boundary,
        description,
      })),
      concepts: (map.concepts ?? []).map(({ id, description }) => ({ id, description })),
    },
    capabilities: ['where', 'search', 'inspect file', 'impact', 'test affected', 'map inspect', 'map check'],
    nextActions: [
      { command: 'repo-context search <query> --json', reason: 'Find bounded source evidence.' },
      { command: 'repo-context where <concept> --json', reason: 'Resolve a curated product concept.' },
      { command: 'repo-context impact --changed --json', reason: 'Select affected domains and verification.' },
    ],
    evidence: [{ kind: 'repository-map', path: context.config.mapPath, exists: true }],
    truncated: false,
  }
}

export const agentInstructions = async (context) => {
  const [map, source] = await Promise.all([
    readRepoMap(context),
    repositorySourceState(context),
  ])
  return {
    schemaVersion: 1,
    command: 'agent instructions',
    subject: 'repository-agent',
    source,
    confidence: 'verified',
    summary: `Use the repository map before broad exploration (${map.domains.length} mapped domain(s)).`,
    map: {
      path: context.config.mapPath,
      domains: map.domains.length,
      concepts: (map.concepts ?? []).length,
    },
    capabilities: ['where', 'search', 'inspect file', 'impact', 'test affected', 'map inspect', 'map check'],
    workflow: {
      knownConcept: 'repo-context where <concept> --summary --json',
      unknownTerm: 'repo-context search <query> --json',
      file: 'repo-context inspect file <path> --json',
      changedFiles: 'repo-context impact --changed --summary --json',
      verification: 'repo-context test affected --changed --summary --json',
      domain: 'repo-context map inspect <domain> --json',
    },
    policy: [
      'Start with a focused repository-context query; do not load the full map unless needed.',
      'Treat command evidence as current only for the reported source commit and dirty fingerprint.',
      'Use impact or test affected before selecting verification commands for a change.',
    ],
    evidence: [{ kind: 'repository-map', path: context.config.mapPath, exists: true }],
    truncated: false,
  }
}

const ensureWithinRepository = (context, candidate) => {
  const normalized = isAbsolute(candidate)
    ? relative(context.rootDirectory, candidate)
    : candidate.replace(/^\.\//, '')
  if (!normalized || normalized === '..' || normalized.startsWith('../') || isAbsolute(normalized)) {
    throw new RepoContextError('File must be inside the repository root.', {
      code: 'FILE_OUTSIDE_REPOSITORY',
    })
  }
  return normalized
}

export const inspectRepositoryFile = async (context, candidate) => {
  const path = ensureWithinRepository(context, candidate)
  let source
  try {
    source = await readFile(resolve(context.rootDirectory, path), 'utf8')
  } catch (error) {
    throw new RepoContextError(`Unable to read repository file "${path}".`, {
      code: 'FILE_NOT_FOUND',
      data: { path, cause: error instanceof Error ? error.message : String(error) },
    })
  }
  const map = await readRepoMap(context)
  const domain = domainForFile(map.domains, path)
  const landmarks = map.domains.flatMap((entry) => entry.landmarks
    .filter((landmark) => landmark.path === path)
    .map((landmark) => ({ domain: entry.id, role: landmark.role, flows: landmark.flows })))
  const markers = [...source.matchAll(new RegExp(
    `@${context.config.markers.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(domain|role|flow)\\s+([^\\r\\n]+)`,
    'g',
  ))].map((match) => ({ kind: match[1], value: match[2].trim() }))
  return resultEnvelope(context, 'inspect file', path, {
    confidence: domain ? 'verified' : 'advisory',
    summary: domain
      ? `File belongs to the ${domain.id} domain.`
      : 'File has no mapped domain boundary.',
    file: { path, bytes: Buffer.byteLength(source, 'utf8'), lines: source.split(/\r?\n/).length },
    domain: domain ? { id: domain.id, boundary: domain.boundary } : null,
    landmarks,
    markers,
    evidence: [{ kind: 'file', path, exists: true }],
    nextActions: domain
      ? [{ command: renderCommand(context, context.config.commands.mapInspect, { domain: domain.id }), reason: 'Inspect mapped dependencies and landmarks.' }]
      : [{ command: `repo-context search ${shellQuote(path)} --json`, reason: 'Find related bounded evidence.' }],
    truncated: false,
  })
}

export const searchRepository = async (context, query, options = {}) => {
  const profileName = options.profile ?? 'default'
  const profile = context.config.search.profiles[profileName]
  if (!profile) {
    throw new RepoContextError(`Unknown search profile "${profileName}".`, {
      code: 'SEARCH_PROFILE_UNKNOWN',
      data: { availableProfiles: Object.keys(context.config.search.profiles) },
    })
  }
  const limit = options.limit ?? profile.limit
  const ignoredPaths = [...new Set([
    ...context.config.source.ignoredPaths,
    ...(profile.ignoredPaths ?? []),
  ])]
  const args = [
    '-n', '-i', '--no-heading', '--color', 'never', '--max-count', String(limit),
    ...ignoredPaths.flatMap((path) => ['-g', `!${path}`, '-g', `!${path}/**`]),
    '--', query, ...(profile.roots ?? context.config.commands.fallbackSearchRoots),
  ]
  let stdout = ''
  try {
    ({ stdout } = await execFileAsync('rg', args, {
      cwd: context.rootDirectory,
      maxBuffer: 20 * 1024 * 1024,
    }))
  } catch (error) {
    if (error?.code === 1) stdout = error.stdout ?? ''
    else {
      throw new RepoContextError('Bounded search requires ripgrep (rg).', {
        code: 'SEARCH_UNAVAILABLE',
      })
    }
  }
  const allMatches = stdout.split('\n').filter(Boolean).map((line) => {
    const match = /^(.*?):(\d+):(.*)$/.exec(line)
    return match
      ? { path: match[1], line: Number(match[2]), text: match[3] }
      : { path: line, line: null, text: '' }
  })
  const matches = allMatches.slice(0, limit)
  return resultEnvelope(context, 'search', query, {
    confidence: 'verified',
    summary: `${matches.length} bounded match(es) in profile "${profileName}".`,
    query: { value: query, profile: profileName, roots: profile.roots, ignoredPaths, limit },
    matches,
    evidence: matches.map(({ path, line }) => ({ kind: 'search-match', path, line })),
    nextActions: matches.slice(0, 5).map(({ path }) => ({
      command: `repo-context inspect file ${shellQuote(path)} --json`,
      reason: 'Inspect a matching file in repository context.',
    })),
    truncated: allMatches.length > matches.length,
  })
}

const renderTemplate = (template, values) =>
  Object.entries(values).reduce(
    (result, [key, value]) => result.replaceAll(`{${key}}`, value),
    template,
  )

const renderCommand = (context, template, values = {}) =>
  renderTemplate(template, { runner: context.config.commands.runner, ...values })

export const repoConceptSuggestions = async (context) => {
  const manifest = await readRepoMap(context)
  return (manifest.concepts ?? []).map(({ id, description }) => ({
    value: id,
    description,
  }))
}

export const whereRepositoryConcept = async (context, value) => {
  const manifest = await readRepoMap(context)
  const normalized = normalizeConcept(value)
  const concept = (manifest.concepts ?? []).find((candidate) =>
    [candidate.id, ...(candidate.aliases ?? [])].some(
      (alias) => normalizeConcept(alias) === normalized,
    )
  )
  if (!concept) {
    const suggestions = (manifest.concepts ?? [])
      .filter((candidate) =>
        [candidate.id, ...(candidate.aliases ?? [])].some((alias) => {
          const normalizedAlias = normalizeConcept(alias)
          return normalizedAlias.includes(normalized)
            || normalized.includes(normalizedAlias)
        })
      )
      .map(({ id, description }) => ({ id, description }))
    const roots = context.config.commands.fallbackSearchRoots.join(' ')
    return resultEnvelope(context, 'where', value, {
      confidence: 'unknown',
      summary: `No curated repository concept matches "${value}".`,
      relevantPaths: [],
      evidence: [],
      suggestions,
      nextActions: [{
        command: `rg -n -i -- ${shellQuote(value)} ${roots}`,
        reason: 'Fall back to a bounded repository search.',
      }],
      truncated: false,
    })
  }

  const relevantPaths = [...new Set([
    ...(concept.entryPoints ?? []),
    ...(concept.contracts ?? []),
    ...(concept.tests ?? []),
  ])]
  const evidence = await Promise.all(relevantPaths.map(async (candidate) => ({
    kind: (concept.tests ?? []).includes(candidate)
      ? 'test'
      : (concept.contracts ?? []).includes(candidate)
        ? 'contract'
        : 'entry-point',
    path: candidate,
    exists: await pathExists(resolve(context.rootDirectory, candidate)),
  })))
  const missingPaths = evidence.filter(({ exists }) => !exists)
  return resultEnvelope(context, 'where', concept.id, {
    confidence: missingPaths.length > 0 ? 'stale' : 'verified',
    summary: concept.description,
    concept,
    relevantPaths,
    evidence,
    nextActions: concept.domains.map((domain) => ({
      command: renderCommand(context, context.config.commands.mapInspect, { domain }),
      reason: `Verify the ${domain} domain before implementation.`,
    })),
    truncated: false,
  })
}

const changedFiles = async (context) => {
  const excluded = gitPathspec(context)
  const [tracked, untracked] = await Promise.all([
    gitOutput(context, ['diff', '--name-only', 'HEAD', '--', '.', ...excluded]),
    gitOutput(context, ['ls-files', '--others', '--exclude-standard']),
  ])
  const ignored = new Set(context.config.source.ignoredPaths)
  return [...new Set([
    ...tracked.split('\n').filter(Boolean),
    ...untracked.split('\n').filter((path) => path && !ignored.has(path)),
  ])].sort()
}

const normalizeFiles = (context, files) =>
  files.map((file) =>
    isAbsolute(file)
      ? relative(context.rootDirectory, file)
      : file.replace(/^\.\//, '')
  )

const domainForFile = (domains, file) =>
  [...domains]
    .sort((left, right) => right.boundary.length - left.boundary.length)
    .find((domain) =>
      file === domain.boundary || file.startsWith(`${domain.boundary}/`)
    )

const discoveryConfidence = async (context, affected, unknownFiles) => {
  const inspected = await Promise.all(
    affected.map(({ id }) => inspectRepoMapDomain(context, id)),
  )
  if (inspected.some(({ confidence }) => confidence === 'stale')) return 'stale'
  if (
    unknownFiles.length > 0
    || inspected.some(({ confidence }) => confidence === 'advisory')
  ) {
    return 'advisory'
  }
  return 'verified'
}

const matchesRule = (rule, directDomainIds, normalizedFiles) => {
  const domainMatch = (rule.domains ?? []).some((id) => directDomainIds.has(id))
  const fileMatch = (rule.files ?? []).some((path) => normalizedFiles.includes(path))
  const prefixMatch = (rule.filePrefixes ?? []).some((prefix) =>
    normalizedFiles.some((file) => file.startsWith(prefix))
  )
  return domainMatch || fileMatch || prefixMatch
}

export const impactRepository = async (context, options = {}) => {
  const manifest = await readRepoMap(context)
  const changed = options.changed ?? false
  const inputFiles = changed
    ? await changedFiles(context)
    : options.files ?? []
  const normalizedFiles = normalizeFiles(context, inputFiles)
  const directDomainIds = new Set()
  const unknownFiles = []
  if (options.domainId) {
    if (!manifest.domains.some(({ id }) => id === options.domainId)) {
      throw new RepoContextError(
        `Unknown repository map domain "${options.domainId}".`,
        {
          code: 'REPO_MAP_DOMAIN_UNKNOWN',
          data: { availableDomains: manifest.domains.map(({ id }) => id) },
        },
      )
    }
    directDomainIds.add(options.domainId)
  }
  for (const file of normalizedFiles) {
    const domain = domainForFile(manifest.domains, file)
    if (domain) directDomainIds.add(domain.id)
    else unknownFiles.push(file)
  }

  const dependentsByDomain = new Map(
    manifest.domains.map(({ id }) => [id, []]),
  )
  for (const domain of manifest.domains) {
    for (const dependency of domain.dependsOn) {
      dependentsByDomain.get(dependency)?.push(domain.id)
    }
  }
  const reasons = new Map(
    [...directDomainIds].map((id) => [id, { kind: 'direct', via: null }]),
  )
  const queue = [...directDomainIds]
  while (queue.length > 0) {
    const current = queue.shift()
    if (!current) continue
    for (const dependent of dependentsByDomain.get(current) ?? []) {
      if (reasons.has(dependent)) continue
      reasons.set(dependent, { kind: 'dependent', via: current })
      queue.push(dependent)
    }
  }
  const affected = [...reasons].flatMap(([id, reason]) => {
    const domain = manifest.domains.find((candidate) => candidate.id === id)
    return domain ? [{ id, path: domain.boundary, reason }] : []
  })
  const direct = affected.filter(({ reason }) => reason.kind === 'direct')
  const testDomainIds = new Set(
    affected
      .filter(({ reason }) =>
        reason.kind === 'direct'
        || (reason.via !== null && directDomainIds.has(reason.via))
      )
      .map(({ id }) => id),
  )
  const testCommands = [...new Set(
    [...testDomainIds].flatMap((id) =>
      (context.config.commands.testsByDomain[id] ?? [])
        .map((command) => renderCommand(context, command)),
    ),
  )]
  if (
    testCommands.length === 0
    && context.config.commands.fallbackTest
    && (normalizedFiles.length > 0 || directDomainIds.size > 0)
  ) {
    testCommands.push(renderCommand(context, context.config.commands.fallbackTest))
  }
  const generatedArtifacts = [...new Set(
    context.config.commands.verificationRules
      .filter((rule) => matchesRule(rule, directDomainIds, normalizedFiles))
      .flatMap((rule) => rule.commands.map((command) => renderCommand(context, command))),
  )]
  const allCommands = [...new Set([...testCommands, ...generatedArtifacts])]
  const confidence = await discoveryConfidence(
    context,
    affected,
    unknownFiles,
  )
  const limit = options.limit ?? 80
  const boundedAffected = affected.slice(0, limit)
  const command = options.command ?? 'impact'
  const summary = command === 'test affected'
    ? `${testCommands.length} affected-test command(s) selected with ${confidence} confidence.`
    : `${direct.length} direct domain(s), ${affected.length - direct.length} dependent domain(s), ${allCommands.length} verification command(s).`
  return resultEnvelope(
    context,
    command,
    options.domainId ?? (changed ? 'current-diff' : normalizedFiles.join(',')),
    {
      confidence,
      summary,
      inputs: {
        changed,
        domain: options.domainId ?? null,
        files: normalizedFiles,
      },
      direct,
      affected: boundedAffected,
      unknownFiles,
      generatedArtifacts,
      tests: {
        commands: testCommands,
        rationale: 'Tests cover directly changed domains and their immediate dependents.',
      },
      evidence: boundedAffected.map(({ id, path, reason }) => ({
        kind: reason.kind,
        domain: id,
        path,
        via: reason.via,
      })),
      nextActions: allCommands.map((nextCommand) => ({
        command: nextCommand,
        reason: testCommands.includes(nextCommand)
          ? 'Exercise affected behavior.'
          : 'Verify an affected generated artifact or repository contract.',
      })),
      truncated: affected.length > boundedAffected.length,
    },
  )
}

export const compactDiscoveryResult = (result) => {
  const compact = {
    schemaVersion: result.schemaVersion,
    command: result.command,
    subject: result.subject,
    confidence: result.confidence,
    summary: result.summary,
    source: result.source,
  }
  if (result.relevantPaths) compact.relevantPaths = result.relevantPaths
  if (result.direct) {
    compact.direct = result.direct.map(({ id, path }) => ({ id, path }))
  }
  if (result.affected) {
    compact.affected = result.affected.map(({ id, reason }) => ({
      id,
      via: reason.via,
    }))
  }
  if (result.unknownFiles?.length) compact.unknownFiles = result.unknownFiles
  if (result.generatedArtifacts?.length) {
    compact.generatedArtifacts = result.generatedArtifacts
  }
  compact.nextActions = result.nextActions.map(({ command }) => command)
  compact.truncated = result.truncated
  return compact
}

export const formatDiscoveryResult = (result) => [
  `${result.confidence.toUpperCase()}: ${result.summary}`,
  ...(result.relevantPaths ?? []).map((path) => `  ${path}`),
  ...(result.affected ?? []).map(({ id, reason }) => {
    const via = reason.via ? ` via ${reason.via}` : ''
    return `  ${id} (${reason.kind}${via})`
  }),
  ...result.nextActions.map(({ command }) => `  → ${command}`),
  ...(result.truncated ? ['  … output truncated; narrow the query'] : []),
].join('\n')
