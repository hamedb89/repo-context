import { countReferenceTokens, estimateTextTokens } from './output.js'
import { calibrateRepository, readCalibration } from './calibration.js'
import { RepoContextError } from './errors.js'
import { readRepositoryFile } from './repository-file.js'
import { searchRepository } from './repo-discovery.js'
import { retrieveTaskCandidates } from './task-retrieval.js'

const clipLine = (line, maximumCharacters) =>
  line.length <= maximumCharacters
    ? line
    : `${line.slice(0, Math.max(0, maximumCharacters - 1))}…`

const snippetForMatch = async (context, match, options) => {
  const source = await readRepositoryFile(context, match.path, 'utf8')
  const lines = source.split(/\r?\n/)
  const startLine = Math.max(1, match.line - options.window)
  const endLine = Math.min(lines.length, match.line + options.window)
  return {
    path: match.path,
    startLine,
    endLine,
    content: lines
      .slice(startLine - 1, endLine)
      .map((line) => clipLine(line, options.maximumLineCharacters))
      .join('\n'),
  }
}

const uniqueMatches = (matches) => {
  const seen = new Set()
  return matches.filter(({ path }) => {
    if (seen.has(path)) return false
    seen.add(path)
    return true
  })
}

const packPayload = ({
  query,
  strategy,
  source,
  confidence,
  budget,
  snippets,
  candidateCount,
  skippedUnreadableFiles,
}) => ({
  schemaVersion: 1,
  command: 'context',
  subject: query,
  strategy,
  source,
  confidence,
  summary: `${snippets.length} source slice(s) selected within a ${budget}-token budget.`,
  budget: {
    requestedTokens: budget,
    estimatedTokens: 0,
    referenceTokens: 0,
    exact: false,
  },
  snippets,
  coverage: {
    matchedFiles: candidateCount,
    selectedFiles: snippets.length,
    skippedUnreadableFiles,
  },
  truncated: snippets.length < candidateCount,
})

const finalizeTokenCounts = (payload) => {
  for (let iteration = 0; iteration < 6; iteration += 1) {
    const serialized = JSON.stringify(payload)
    const estimatedTokens = estimateTextTokens(serialized)
    const referenceTokens = countReferenceTokens(serialized)
    if (payload.budget.estimatedTokens === estimatedTokens
      && payload.budget.referenceTokens === referenceTokens) {
      break
    }
    payload.budget.estimatedTokens = estimatedTokens
    payload.budget.referenceTokens = referenceTokens
  }
  return payload
}

export const createContextPack = async (context, query, options = {}) => {
  const budget = options.budget ?? 800
  const window = options.window ?? 3
  const maximumLineCharacters = options.maximumLineCharacters ?? 240
  let calibration = options.strategy === undefined
    ? await readCalibration(context)
    : null
  if (options.strategy === undefined
    && context.config.calibration.auto
    && !calibration.fresh) {
    await calibrateRepository(context)
    calibration = await readCalibration(context)
  }
  const strategy = options.strategy
    ?? (calibration?.available ? 'gated-mapped' : 'exact')
  if (!['exact', 'ranked', 'mapped', 'gated-mapped'].includes(strategy)) {
    throw new RepoContextError(`Unknown context retrieval strategy "${strategy}".`, {
      code: 'CONTEXT_STRATEGY_UNKNOWN',
    })
  }
  const policy = options.policy ?? calibration?.policy
  const search = strategy === 'exact'
    ? await searchRepository(context, query, {
      profile: options.profile,
      regex: options.regex,
      limit: options.limit,
    })
    : await retrieveTaskCandidates(context, query, {
      profile: options.profile,
      limit: options.limit,
      mapAssisted: strategy === 'mapped' || strategy === 'gated-mapped',
      gated: strategy === 'gated-mapped',
      policy,
    })
  const candidates = uniqueMatches(search.matches ?? search.candidates)
  const discoveredCandidates = uniqueMatches(
    search.discoveryCandidates ?? search.matches ?? search.candidates,
  )
  const snippets = []
  let skippedUnreadableFiles = 0
  for (const match of candidates) {
    let snippet
    try {
      snippet = await snippetForMatch(context, match, { window, maximumLineCharacters })
    } catch {
      skippedUnreadableFiles += 1
      continue
    }
    const candidate = finalizeTokenCounts(packPayload({
      query,
      strategy,
      source: search.source,
      confidence: search.confidence,
      budget,
      snippets: [...snippets, snippet],
      candidateCount: candidates.length,
      skippedUnreadableFiles,
    }))
    if (candidate.budget.referenceTokens > budget) break
    snippets.push(snippet)
  }
  const result = finalizeTokenCounts(packPayload({
    query,
    strategy,
    source: search.source,
    confidence: search.confidence,
    budget,
    snippets,
    candidateCount: candidates.length,
    skippedUnreadableFiles,
  }))
  Object.defineProperty(result, 'diagnostics', {
    enumerable: false,
    value: {
      discoveredPaths: discoveredCandidates.map(({ path }) => path),
      selectedPaths: candidates.map(({ path }) => path),
    },
  })
  return result
}
