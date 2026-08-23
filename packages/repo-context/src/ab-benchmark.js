import { createContextPack } from './context-pack.js';
import { countReferenceTokens, estimateTextTokens } from './output.js';
import { readRepositoryFile } from './repository-file.js';
import { repositorySourceState, searchRepository } from './repo-discovery.js';

const uniquePaths = (matches, limit) =>
  [...new Set(matches.map(({ path }) => path))].slice(0, limit);

const wholeFileTokens = async (context, paths) => {
  let bytes = 0;
  let referenceTokens = 0;
  let filesRead = 0;
  for (const path of paths) {
    try {
      const source = await readRepositoryFile(context, path, 'utf8');
      bytes += Buffer.byteLength(source, 'utf8');
      referenceTokens += countReferenceTokens(source);
      filesRead += 1;
    } catch {
      // A file changing between retrieval and measurement is excluded.
    }
  }
  return {
    estimatedTokens: Math.ceil(bytes / 4),
    referenceTokens,
    filesRead,
  };
};

const expectedHits = (paths, expectedPaths) => expectedPaths.filter((path) => paths.includes(path));

const expectedMetrics = (paths, expectedPaths) => {
  const hits = expectedHits(paths, expectedPaths).length;
  return {
    expected: expectedPaths.length,
    hits,
    recall: expectedPaths.length === 0 ? null : hits / expectedPaths.length,
  };
};

const estimateAccuracy = (estimatedTokens, referenceTokens) => ({
  estimatedTokens,
  referenceTokens,
  difference: estimatedTokens - referenceTokens,
  absolutePercentError:
    referenceTokens === 0
      ? 0
      : Number(((Math.abs(estimatedTokens - referenceTokens) / referenceTokens) * 100).toFixed(2)),
});

export const benchmarkContextPack = async (context, query, options = {}) => {
  const source = await repositorySourceState(context);
  if (source.dirty && !options.allowDirty) {
    throw new Error(
      'A/B benchmarking requires a clean target repository; use --allow-dirty only for an exploratory run.',
    );
  }
  const baselineFiles = options.baselineFiles ?? 5;
  const expectedPaths = options.expectedPaths ?? [];
  const expectedTests = options.expectedTests ?? [];
  const forbiddenPathPatterns = (options.forbiddenPathPatterns ?? []).map(
    (pattern) => new RegExp(pattern),
  );
  const search = await searchRepository(context, query, {
    profile: options.profile,
    regex: options.regex,
    limit: options.limit,
  });
  const oraclePaths = [...new Set([...expectedPaths, ...expectedTests])];
  const baselinePaths =
    oraclePaths.length > 0
      ? oraclePaths.slice(0, baselineFiles)
      : uniquePaths(search.matches, baselineFiles);
  const baselineReceiptTokens = estimateTextTokens(JSON.stringify(search));
  const baselineReceiptReferenceTokens = countReferenceTokens(JSON.stringify(search));
  const baselineSource = await wholeFileTokens(context, baselinePaths);
  const pack = await createContextPack(context, query, options);
  const packPaths = pack.snippets.map(({ path }) => path);
  const packTokens = estimateTextTokens(JSON.stringify(pack));
  const packReferenceTokens = countReferenceTokens(JSON.stringify(pack));
  const baselineTotalTokens = baselineReceiptTokens + baselineSource.estimatedTokens;
  const baselineReferenceTokens = baselineReceiptReferenceTokens + baselineSource.referenceTokens;
  return {
    schemaVersion: 1,
    command: 'bench ab',
    safety: {
      sourcePersisted: false,
      sourceIncludedInResult: false,
      targetWasDirty: source.dirty,
    },
    query: { value: query, profile: options.profile ?? 'default' },
    baseline: {
      comparator:
        oraclePaths.length > 0
          ? 'exact-search-receipt-plus-oracle-gold-whole-files'
          : 'exact-search-receipt-plus-top-search-whole-files',
      receiptTokens: baselineReceiptTokens,
      referenceReceiptTokens: baselineReceiptReferenceTokens,
      estimatedWholeFileTokens: baselineSource.estimatedTokens,
      referenceWholeFileTokens: baselineSource.referenceTokens,
      estimatedWorkflowTokens: baselineTotalTokens,
      referenceWorkflowTokens: baselineReferenceTokens,
      filesRead: baselineSource.filesRead,
      paths: expectedMetrics(baselinePaths, expectedPaths),
      tests: expectedMetrics(baselinePaths, expectedTests),
    },
    contextPack: {
      estimatedTokens: packTokens,
      referenceTokens: packReferenceTokens,
      filesRead: packPaths.length,
      paths: expectedMetrics(packPaths, expectedPaths),
      discoveryPaths: expectedMetrics(
        pack.diagnostics?.discoveredPaths ?? packPaths,
        expectedPaths,
      ),
      selectedPaths: expectedMetrics(pack.diagnostics?.selectedPaths ?? packPaths, expectedPaths),
      tests: expectedMetrics(packPaths, expectedTests),
      forbiddenPathHits: packPaths.filter((path) =>
        forbiddenPathPatterns.some((pattern) => pattern.test(path)),
      ).length,
      requestedBudget: pack.budget.requestedTokens,
      truncated: pack.truncated,
    },
    comparison: {
      estimatedTokensSaved: Math.max(baselineTotalTokens - packTokens, 0),
      estimatedTokenReductionPercent:
        baselineTotalTokens === 0
          ? 0
          : Number((((baselineTotalTokens - packTokens) / baselineTotalTokens) * 100).toFixed(2)),
      referenceTokensSaved: Math.max(baselineReferenceTokens - packReferenceTokens, 0),
      referenceTokenReductionPercent:
        baselineReferenceTokens === 0
          ? 0
          : Number(
              (
                ((baselineReferenceTokens - packReferenceTokens) / baselineReferenceTokens) *
                100
              ).toFixed(2),
            ),
    },
    tokenEstimateAccuracy: {
      baselineReceipt: estimateAccuracy(baselineReceiptTokens, baselineReceiptReferenceTokens),
      baselineSource: estimateAccuracy(
        baselineSource.estimatedTokens,
        baselineSource.referenceTokens,
      ),
      contextPack: estimateAccuracy(packTokens, packReferenceTokens),
    },
  };
};
