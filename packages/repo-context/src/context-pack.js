import { countReferenceTokens, estimateTextTokens } from './output.js';
import { calibrateRepository, readCalibration } from './calibration.js';
import { RepoContextError } from './errors.js';
import { readRepositoryFile } from './repository-file.js';
import { searchRepository } from './repo-discovery.js';
import { createSemanticContext } from './semantic-context.js';
import { retrieveTaskCandidates } from './task-retrieval.js';

const clipLine = (line, maximumCharacters) =>
  line.length <= maximumCharacters ? line : `${line.slice(0, Math.max(0, maximumCharacters - 1))}…`;

const snippetForMatch = async (context, match, options) => {
  const source = await readRepositoryFile(context, match.path, 'utf8');
  const lines = source.split(/\r?\n/);
  const startLine = Math.max(1, match.line - options.window);
  const endLine = Math.min(lines.length, match.line + options.window);
  return {
    path: match.path,
    startLine,
    endLine,
    content: lines
      .slice(startLine - 1, endLine)
      .map((line) => clipLine(line, options.maximumLineCharacters))
      .join('\n'),
  };
};

const uniqueMatches = (matches) => {
  const seen = new Set();
  return matches.filter(({ path }) => {
    if (seen.has(path)) return false;
    seen.add(path);
    return true;
  });
};

const packPayload = ({
  query,
  strategy,
  source,
  confidence,
  budget,
  snippets,
  semantic,
  candidateCount,
  skippedUnreadableFiles,
}) => ({
  schemaVersion: 1,
  command: 'context',
  subject: query,
  strategy,
  source,
  confidence,
  summary: `${snippets.length} source slice(s)${semantic ? ' and one semantic map' : ''} selected within a ${budget}-token budget.`,
  budget: {
    requestedTokens: budget,
    estimatedTokens: 0,
    referenceTokens: 0,
    exact: false,
  },
  snippets,
  ...(semantic ? { semantic } : {}),
  coverage: {
    matchedFiles: candidateCount,
    selectedFiles: snippets.length,
    skippedUnreadableFiles,
  },
  truncated: snippets.length < candidateCount,
});

const finalizeTokenCounts = (payload) => {
  for (let iteration = 0; iteration < 6; iteration += 1) {
    const serialized = JSON.stringify(payload);
    const estimatedTokens = estimateTextTokens(serialized);
    const referenceTokens = countReferenceTokens(serialized);
    if (
      payload.budget.estimatedTokens === estimatedTokens &&
      payload.budget.referenceTokens === referenceTokens
    ) {
      break;
    }
    payload.budget.estimatedTokens = estimatedTokens;
    payload.budget.referenceTokens = referenceTokens;
  }
  return payload;
};

export const createContextPack = async (context, query, options = {}) => {
  const budget = options.budget ?? 800;
  const window = options.window ?? 3;
  const maximumLineCharacters = options.maximumLineCharacters ?? 240;
  let calibration = options.strategy === undefined ? await readCalibration(context) : null;
  if (options.strategy === undefined && context.config.calibration.auto && !calibration.fresh) {
    await calibrateRepository(context);
    calibration = await readCalibration(context);
  }
  const strategy = options.strategy ?? (calibration?.available ? 'gated-mapped' : 'exact');
  if (!['exact', 'ranked', 'mapped', 'gated-mapped'].includes(strategy)) {
    throw new RepoContextError(`Unknown context retrieval strategy "${strategy}".`, {
      code: 'CONTEXT_STRATEGY_UNKNOWN',
    });
  }
  const policy = options.policy ?? calibration?.policy;
  const search =
    strategy === 'exact'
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
        });
  const candidates = uniqueMatches(search.matches ?? search.candidates);
  const discoveredCandidates = uniqueMatches(
    search.discoveryCandidates ?? search.matches ?? search.candidates,
  );
  let semantic = null;
  try {
    semantic = await createSemanticContext(context, query, {
      enabled: options.semantic,
      maximumTokens: Math.min(
        context.config.semantic.maximumTokens,
        Math.max(1, Math.floor(budget / 2)),
      ),
    });
  } catch {
    // Semantic context is supplemental. Retrieval remains available if its
    // local cache is unsafe, unavailable, or corrupt.
  }
  if (semantic) {
    semantic = {
      ...semantic,
      evidenceMode: candidates.length > 0 ? 'source-supported' : 'map-only-advisory',
    };
  }
  let activeSemantic = semantic;
  const snippets = [];
  let skippedUnreadableFiles = 0;
  for (const match of candidates) {
    let snippet;
    try {
      snippet = await snippetForMatch(context, match, { window, maximumLineCharacters });
    } catch {
      skippedUnreadableFiles += 1;
      continue;
    }
    const candidate = finalizeTokenCounts(
      packPayload({
        query,
        strategy,
        source: search.source,
        confidence: search.confidence,
        budget,
        snippets: [...snippets, snippet],
        semantic: activeSemantic,
        candidateCount: candidates.length,
        skippedUnreadableFiles,
      }),
    );
    if (candidate.budget.referenceTokens > budget) {
      // A semantic map is supplemental evidence. It must never displace the first
      // readable source slice for a task that has retrieval candidates.
      if (snippets.length === 0 && activeSemantic) {
        const withoutSemantic = finalizeTokenCounts(
          packPayload({
            query,
            strategy,
            source: search.source,
            confidence: search.confidence,
            budget,
            snippets: [...snippets, snippet],
            semantic: null,
            candidateCount: candidates.length,
            skippedUnreadableFiles,
          }),
        );
        if (withoutSemantic.budget.referenceTokens <= budget) {
          activeSemantic = null;
          snippets.push(snippet);
          continue;
        }
      }
      break;
    }
    snippets.push(snippet);
  }
  let result = finalizeTokenCounts(
    packPayload({
      query,
      strategy,
      source: search.source,
      confidence: search.confidence,
      budget,
      snippets,
      semantic: candidates.length > 0 && snippets.length === 0 ? null : activeSemantic,
      candidateCount: candidates.length,
      skippedUnreadableFiles,
    }),
  );
  if (result.budget.referenceTokens > budget && activeSemantic) {
    result = finalizeTokenCounts(
      packPayload({
        query,
        strategy,
        source: search.source,
        confidence: search.confidence,
        budget,
        snippets,
        semantic: null,
        candidateCount: candidates.length,
        skippedUnreadableFiles,
      }),
    );
  }
  Object.defineProperty(result, 'diagnostics', {
    enumerable: false,
    value: {
      discoveredPaths: discoveredCandidates.map(({ path }) => path),
      selectedPaths: candidates.map(({ path }) => path),
    },
  });
  return result;
};
