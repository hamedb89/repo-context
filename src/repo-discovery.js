import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, readFile } from 'node:fs/promises'
import { isAbsolute, relative, resolve } from 'node:path'
import { promisify } from 'node:util'

import { RepoContextError } from './errors.js'
import { inspectRepoMapDomain, readRepoMap } from './repo-map.js'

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

const renderTemplate = (template, values) =>
  Object.entries(values).reduce(
    (result, [key, value]) => result.replaceAll(`{${key}}`, value),
    template,
  )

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
      command: renderTemplate(context.config.commands.mapInspect, { domain }),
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
    [...testDomainIds].flatMap(
      (id) => context.config.commands.testsByDomain[id] ?? [],
    ),
  )]
  if (
    testCommands.length === 0
    && context.config.commands.fallbackTest
    && (normalizedFiles.length > 0 || directDomainIds.size > 0)
  ) {
    testCommands.push(context.config.commands.fallbackTest)
  }
  const generatedArtifacts = [...new Set(
    context.config.commands.verificationRules
      .filter((rule) => matchesRule(rule, directDomainIds, normalizedFiles))
      .flatMap((rule) => rule.commands),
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
