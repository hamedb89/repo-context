import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { promisify } from 'node:util'

import { repositorySourceState } from './repo-discovery.js'
import { RepoContextError } from './errors.js'
import { readRepoMap } from './repo-map.js'
import {
  defaultRetrievalPolicy,
  retrieveTaskCandidates,
  selectGatedCandidates,
} from './task-retrieval.js'

const execFileAsync = promisify(execFile)
const calibrationSchemaVersion = 1
const calibrationEngineVersion = 1

const rounded = (value) => Number(value.toFixed(3))
const hashValue = (value) => createHash('sha256').update(value).digest('hex')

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

const cachePath = async (context) => {
  if (context.config.calibration.artifactPath) {
    return isAbsolute(context.config.calibration.artifactPath)
      ? context.config.calibration.artifactPath
      : resolve(context.rootDirectory, context.config.calibration.artifactPath)
  }
  const gitPath = await gitOutput(context, ['rev-parse', '--git-path', 'repo-context/calibration.json'])
  return gitPath
    ? resolve(context.rootDirectory, gitPath)
    : resolve(context.rootDirectory, '.repo-context/calibration.json')
}

const readOptional = async (path) => {
  try {
    return await readFile(path)
  } catch {
    return Buffer.from('')
  }
}

export const calibrationFingerprint = async (context) => {
  const source = await repositorySourceState(context)
  const [config, map] = await Promise.all([
    readOptional(context.configPath),
    readOptional(resolve(context.rootDirectory, context.config.mapPath)),
  ])
  return hashValue(JSON.stringify({
    engine: calibrationEngineVersion,
    commit: source.commit,
    dirtyFingerprint: source.commit ? source.dirtyFingerprint : null,
    config: hashValue(config),
    map: hashValue(map),
  })).slice(0, 24)
}

const pathExists = async (path) => {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

const historyCases = async (context, maximum) => {
  const output = await gitOutput(context, [
    'log',
    `-${Math.max(maximum * 3, 20)}`,
    '--format=%x1e%s',
    '--name-only',
    '--no-renames',
  ])
  if (!output) return []
  const profile = context.config.search.profiles.default
  const roots = profile.roots ?? context.config.commands.fallbackSearchRoots
  const ignored = context.config.source.ignoredPaths
  const cases = []
  for (const record of output.split('\x1e').filter(Boolean)) {
    const [query, ...rawPaths] = record.split('\n').map((value) => value.trim()).filter(Boolean)
    if (!query || query.split(/\s+/).length < 2) continue
    const expectedPaths = []
    for (const path of [...new Set(rawPaths)]) {
      const inRoot = roots.some((root) => path === root || path.startsWith(`${root}/`))
      const isIgnored = ignored.some((entry) => path === entry || path.startsWith(`${entry}/`))
      if (inRoot && !isIgnored && await pathExists(resolve(context.rootDirectory, path))) {
        expectedPaths.push(path)
      }
    }
    if (expectedPaths.length === 0) continue
    cases.push({
      id: `history-${hashValue(`${query}\0${expectedPaths.join('\0')}`).slice(0, 12)}`,
      kind: 'positive',
      query,
      expectedPaths,
      source: 'git-history',
    })
    if (cases.length >= maximum) break
  }
  return cases
}

const mapCases = async (context, maximum) => {
  let map
  try {
    map = await readRepoMap(context)
  } catch {
    return []
  }
  const positives = (map.concepts ?? []).flatMap((concept) => {
    const expectedPaths = concept.entryPoints ?? []
    if (expectedPaths.length === 0) return []
    return [{
      id: `map-${concept.id}`,
      kind: 'positive',
      query: concept.id.replaceAll('-', ' '),
      expectedPaths,
      source: 'repository-map',
    }]
  })
  const concepts = (map.concepts ?? []).map(({ id }) => id.replaceAll('-', ' '))
  const negatives = []
  for (let index = 0; index + 1 < concepts.length; index += 2) {
    negatives.push({
      id: `cross-concept-${index}`,
      kind: 'negative',
      query: `${concepts[index]} ${concepts[index + 1]}`,
      expectedPaths: [],
      source: 'synthetic-cross-concept',
    })
  }
  negatives.push({
    id: 'synthetic-absent',
    kind: 'negative',
    query: `zxqv${hashValue(context.rootDirectory).slice(0, 10)}`,
    expectedPaths: [],
    source: 'synthetic-absent',
  })
  return [...positives, ...negatives].slice(0, maximum)
}

export const generateCalibrationCorpus = async (context, options = {}) => {
  const maximumCases = options.maximumCases ?? context.config.calibration.maximumCases
  const mapMaximum = Math.max(2, Math.floor(maximumCases / 2))
  const [mapped, historical] = await Promise.all([
    mapCases(context, mapMaximum),
    historyCases(context, maximumCases - mapMaximum),
  ])
  const deduplicated = new Map()
  for (const entry of [...mapped, ...historical]) {
    const key = `${entry.kind}\0${entry.query}`
    if (!deduplicated.has(key)) deduplicated.set(key, entry)
  }
  return [...deduplicated.values()].slice(0, maximumCases)
}

const policyGrid = () => {
  const policies = []
  for (const minimumCoverage of [0.5, 0.6, 0.7, 0.8]) {
    for (const minimumScore of [6, 8, 10, 12]) {
      for (const maximumFiles of [3, 5, 8]) {
        for (const requirePathSignal of [true, false]) {
          policies.push({
            ...defaultRetrievalPolicy,
            minimumCoverage,
            minimumScore,
            maximumFiles,
            requirePathSignal,
          })
        }
      }
    }
  }
  return policies
}

const splitCases = (cases) => {
  const splitKind = (kind) => {
    const entries = cases
      .filter((entry) => entry.kind === kind)
      .sort((left, right) => hashValue(left.id).localeCompare(hashValue(right.id)))
    const validationCount = entries.length >= 2 ? Math.max(1, Math.floor(entries.length * 0.2)) : 0
    return {
      train: entries.slice(validationCount),
      validation: entries.slice(0, validationCount),
    }
  }
  const positive = splitKind('positive')
  const negative = splitKind('negative')
  return {
    train: [...positive.train, ...negative.train],
    validation: [...positive.validation, ...negative.validation],
  }
}

const metricsFor = (evidence, policy) => {
  const results = evidence.map(({ entry, retrieval }) => {
    const candidates = selectGatedCandidates(
      retrieval.candidates,
      retrieval.plan,
      retrieval.mapEvidence.exactConcepts,
      policy,
    )
    const selectedPaths = new Set(candidates.map(({ path }) => path))
    const passed = entry.kind === 'positive'
      ? entry.expectedPaths.some((path) => selectedPaths.has(path))
      : candidates.length === 0
    return { kind: entry.kind, passed, files: candidates.length }
  })
  const positives = results.filter(({ kind }) => kind === 'positive')
  const negatives = results.filter(({ kind }) => kind === 'negative')
  return {
    cases: results.length,
    positiveCases: positives.length,
    positiveRecall: positives.length === 0
      ? null
      : rounded(positives.filter(({ passed }) => passed).length / positives.length),
    negativeCases: negatives.length,
    negativeAbstention: negatives.length === 0
      ? null
      : rounded(negatives.filter(({ passed }) => passed).length / negatives.length),
    meanSelectedFiles: results.length === 0
      ? 0
      : rounded(results.reduce((total, { files }) => total + files, 0) / results.length),
  }
}

const meetsThresholds = (metrics, config) =>
  (metrics.positiveRecall ?? 0) >= config.minimumPositiveRecall
  && (metrics.negativeAbstention ?? 0) >= config.minimumNegativeAbstention

export const optimizeRetrievalPolicy = (trainEvidence, validationEvidence, config) => {
  const scored = policyGrid().map((policy) => ({
    policy,
    train: metricsFor(trainEvidence, policy),
  })).sort((left, right) => {
    const leftEligible = meetsThresholds(left.train, config)
    const rightEligible = meetsThresholds(right.train, config)
    return Number(rightEligible) - Number(leftEligible)
      || (right.train.positiveRecall ?? 0) - (left.train.positiveRecall ?? 0)
      || (right.train.negativeAbstention ?? 0) - (left.train.negativeAbstention ?? 0)
      || left.train.meanSelectedFiles - right.train.meanSelectedFiles
  })
  const winner = scored[0]
  const validation = metricsFor(validationEvidence, winner.policy)
  const validationHasBothKinds = validation.positiveCases > 0 && validation.negativeCases > 0
  return {
    policy: winner.policy,
    train: winner.train,
    validation,
    adopted: meetsThresholds(winner.train, config)
      && validationHasBothKinds
      && meetsThresholds(validation, config),
    policiesEvaluated: scored.length,
  }
}

const evidenceFor = async (context, cases) => {
  const evidence = []
  for (const entry of cases) {
    const retrieval = await retrieveTaskCandidates(context, entry.query, {
      mapAssisted: true,
      gated: false,
      limit: context.config.search.profiles.default.limit ?? 40,
    })
    evidence.push({ entry, retrieval })
  }
  return evidence
}

export const readCalibration = async (context, options = {}) => {
  const path = await cachePath(context)
  let cached
  try {
    cached = JSON.parse(await readFile(path, 'utf8'))
  } catch {
    return { available: false, fresh: false, reason: 'missing', storage: 'local' }
  }
  const fingerprint = await calibrationFingerprint(context)
  const ageHours = (Date.now() - Date.parse(cached.calibratedAt)) / 3_600_000
  const compatible = cached.schemaVersion === calibrationSchemaVersion
    && cached.engineVersion === calibrationEngineVersion
  const matchesRepository = cached.fingerprint === fingerprint
  const maximumAgeHours = options.maximumAgeHours
    ?? context.config.calibration.maximumAgeHours
  const fresh = compatible
    && matchesRepository
    && ageHours <= maximumAgeHours
  return {
    available: compatible && matchesRepository,
    adopted: Boolean(cached.adopted),
    fresh,
    reason: !compatible
      ? 'engine-changed'
      : !matchesRepository
        ? 'repository-changed'
        : fresh
          ? 'fresh'
          : 'expired',
    storage: 'local',
    calibratedAt: cached.calibratedAt,
    policy: compatible && matchesRepository
      ? cached.adopted ? cached.policy : defaultRetrievalPolicy
      : null,
    metrics: cached.metrics,
  }
}

export const calibrateRepository = async (context, options = {}) => {
  if (options.ifStale) {
    const current = await readCalibration(context, {
      maximumAgeHours: options.maximumAgeHours,
    })
    if (current.fresh) {
      return {
        schemaVersion: 1,
        command: 'calibrate',
        status: 'unchanged',
        calibration: current,
      }
    }
  }
  const cases = await generateCalibrationCorpus(context, options)
  const split = splitCases(cases)
  const [trainEvidence, validationEvidence] = await Promise.all([
    evidenceFor(context, split.train),
    evidenceFor(context, split.validation),
  ])
  const optimized = optimizeRetrievalPolicy(
    trainEvidence,
    validationEvidence,
    context.config.calibration,
  )
  const artifact = {
    schemaVersion: calibrationSchemaVersion,
    engineVersion: calibrationEngineVersion,
    calibratedAt: new Date().toISOString(),
    fingerprint: await calibrationFingerprint(context),
    adopted: optimized.adopted,
    policy: optimized.policy,
    metrics: {
      corpus: {
        cases: cases.length,
        trainCases: split.train.length,
        validationCases: split.validation.length,
        sources: Object.fromEntries([...new Set(cases.map(({ source }) => source))]
          .map((source) => [source, cases.filter((entry) => entry.source === source).length])),
      },
      train: optimized.train,
      validation: optimized.validation,
      policiesEvaluated: optimized.policiesEvaluated,
    },
  }
  const path = await cachePath(context)
  try {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 })
  } catch (error) {
    throw new RepoContextError('Unable to write the local calibration cache.', {
      code: 'CALIBRATION_CACHE_WRITE_FAILED',
      data: { cause: error instanceof Error ? error.message : String(error) },
    })
  }
  return {
    schemaVersion: 1,
    command: 'calibrate',
    status: optimized.adopted ? 'adopted' : 'fallback',
    storage: 'local',
    policy: optimized.adopted ? optimized.policy : defaultRetrievalPolicy,
    metrics: artifact.metrics,
  }
}
