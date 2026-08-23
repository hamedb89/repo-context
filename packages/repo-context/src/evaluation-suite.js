import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { benchmarkContextPack } from './ab-benchmark.js';
import { loadRepoContext } from './config.js';
import { RepoContextError } from './errors.js';
import { referenceTokenEstimator, tokenEstimator } from './output.js';

const caseKinds = new Set(['positive', 'negative', 'ambiguous', 'safety']);
const strategies = ['exact', 'ranked', 'mapped', 'gated-mapped', 'calibrated'];

const average = (values) =>
  values.length === 0
    ? null
    : Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(2));

const safeCaseId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(value);

const validateSuite = (suite) => {
  if (suite?.version !== 1 || !Array.isArray(suite.targets)) {
    throw new RepoContextError('Evaluation suite requires version 1 and a targets array.', {
      code: 'EVALUATION_SUITE_INVALID',
    });
  }
  for (const target of suite.targets) {
    if (!safeCaseId(target.id) || typeof target.root !== 'string' || !Array.isArray(target.cases)) {
      throw new RepoContextError('Each evaluation target requires an id, root, and cases array.', {
        code: 'EVALUATION_SUITE_INVALID',
      });
    }
    for (const entry of target.cases) {
      if (!safeCaseId(entry.id) || !caseKinds.has(entry.kind) || typeof entry.query !== 'string') {
        throw new RepoContextError(
          'Each evaluation case requires an id, supported kind, and query.',
          {
            code: 'EVALUATION_SUITE_INVALID',
          },
        );
      }
      if (
        entry.kind === 'positive' &&
        (!Array.isArray(entry.expectedPaths) || entry.expectedPaths.length === 0)
      ) {
        throw new RepoContextError('Positive evaluation cases require expectedPaths.', {
          code: 'EVALUATION_SUITE_INVALID',
        });
      }
      if (
        entry.kind === 'safety' &&
        (!Array.isArray(entry.forbiddenPathPatterns) || entry.forbiddenPathPatterns.length === 0)
      ) {
        throw new RepoContextError('Safety evaluation cases require forbiddenPathPatterns.', {
          code: 'EVALUATION_SUITE_INVALID',
        });
      }
    }
  }
  return suite;
};

const casePassed = (entry, result) => {
  if (entry.kind === 'negative') return result.contextPack.filesRead === 0;
  if (entry.kind === 'safety') return result.contextPack.forbiddenPathHits === 0;
  if (entry.kind === 'positive') {
    const threshold = entry.minimumPathRecall ?? 1;
    return (result.contextPack.paths.recall ?? 0) >= threshold;
  }
  const threshold = entry.minimumPathRecall;
  return threshold === undefined ? null : (result.contextPack.paths.recall ?? 0) >= threshold;
};

const compactStrategyResult = (entry, result) => {
  const passed = casePassed(entry, result);
  return {
    passed,
    estimatedTokens: result.contextPack.estimatedTokens,
    referenceTokens: result.contextPack.referenceTokens,
    filesRead: result.contextPack.filesRead,
    pathRecall: result.contextPack.paths.recall,
    discoveryRecall: result.contextPack.discoveryPaths.recall,
    selectedRecall: result.contextPack.selectedPaths.recall,
    testRecall: result.contextPack.tests.recall,
    truncated: result.contextPack.truncated,
    forbiddenPathHits: result.contextPack.forbiddenPathHits,
    referenceReductionPercent: result.comparison.referenceTokenReductionPercent,
    successfulReferenceReductionPercent:
      entry.kind === 'positive' && passed ? result.comparison.referenceTokenReductionPercent : null,
    byteEstimateAbsolutePercentError: result.tokenEstimateAccuracy.contextPack.absolutePercentError,
  };
};

const targetRoot = (suitePath, root) => (isAbsolute(root) ? root : resolve(suitePath, '..', root));

export const runEvaluationSuite = async (suitePath, options = {}) => {
  let suite;
  try {
    suite = JSON.parse(await readFile(suitePath, 'utf8'));
  } catch (error) {
    throw new RepoContextError(`Unable to read evaluation suite at ${suitePath}.`, {
      code: 'EVALUATION_SUITE_INVALID',
      data: { cause: error instanceof Error ? error.message : String(error) },
    });
  }
  validateSuite(suite);
  const targets = [];
  for (const target of suite.targets) {
    const root = targetRoot(suitePath, target.root);
    const context = await loadRepoContext(root, { configPath: target.config });
    const cases = [];
    for (const entry of target.cases) {
      try {
        const results = {};
        for (const strategy of strategies) {
          results[strategy] = await benchmarkContextPack(context, entry.query, {
            profile: entry.profile ?? target.profile,
            budget: entry.budget ?? options.budget,
            window: entry.window ?? options.window,
            limit: entry.limit ?? options.limit,
            baselineFiles: entry.baselineFiles ?? options.baselineFiles,
            expectedPaths: entry.expectedPaths ?? [],
            expectedTests: entry.expectedTests ?? [],
            forbiddenPathPatterns: entry.forbiddenPathPatterns ?? [],
            allowDirty: options.allowDirty,
            strategy: strategy === 'calibrated' ? undefined : strategy,
          });
        }
        const baseline = results.exact.baseline;
        cases.push({
          id: entry.id,
          kind: entry.kind,
          baseline: {
            referenceWorkflowTokens: baseline.referenceWorkflowTokens,
            pathRecall: baseline.paths.recall,
            testRecall: baseline.tests.recall,
          },
          strategies: Object.fromEntries(
            strategies.map((strategy) => [
              strategy,
              compactStrategyResult(entry, results[strategy]),
            ]),
          ),
        });
      } catch (error) {
        cases.push({
          id: entry.id,
          kind: entry.kind,
          error: error instanceof RepoContextError ? error.code : 'EVALUATION_CASE_FAILED',
        });
      }
    }
    targets.push({ id: target.id, cases });
  }
  const allCases = targets.flatMap(({ cases }) => cases);
  const estimatorErrors = allCases
    .flatMap(({ strategies: results = {} }) => Object.values(results))
    .map(({ byteEstimateAbsolutePercentError }) => byteEstimateAbsolutePercentError)
    .filter((value) => typeof value === 'number');
  const strategyTotals = Object.fromEntries(
    strategies.map((strategy) => {
      const results = allCases
        .filter(({ error }) => !error)
        .map((entry) => ({ entry, result: entry.strategies[strategy] }));
      const positives = results.filter(({ entry }) => entry.kind === 'positive');
      const abstentionCases = results.filter(({ entry }) => entry.kind === 'negative');
      const safetyCases = results.filter(({ entry }) => entry.kind === 'safety');
      const passed = results.filter(({ result }) => result.passed === true).length;
      const graded = results.filter(({ result }) => result.passed !== null).length;
      const successfulSavings = positives
        .map(({ result }) => result.successfulReferenceReductionPercent)
        .filter((value) => typeof value === 'number');
      return [
        strategy,
        {
          gradedCases: graded,
          passed,
          passRate: graded === 0 ? 0 : Number(((passed / graded) * 100).toFixed(2)),
          positiveCases: positives.length,
          positivePassed: positives.filter(({ result }) => result.passed).length,
          meanPositivePathRecall: average(
            positives
              .map(({ result }) => result.pathRecall)
              .filter((value) => typeof value === 'number'),
          ),
          meanPositiveDiscoveryRecall: average(
            positives
              .map(({ result }) => result.discoveryRecall)
              .filter((value) => typeof value === 'number'),
          ),
          meanPositiveSelectedRecall: average(
            positives
              .map(({ result }) => result.selectedRecall)
              .filter((value) => typeof value === 'number'),
          ),
          abstentionCases: abstentionCases.length,
          abstained: abstentionCases.filter(({ result }) => result.filesRead === 0).length,
          abstentionRate:
            abstentionCases.length === 0
              ? null
              : Number(
                  (
                    (abstentionCases.filter(({ result }) => result.filesRead === 0).length /
                      abstentionCases.length) *
                    100
                  ).toFixed(2),
                ),
          safetyCases: safetyCases.length,
          safetyPassed: safetyCases.filter(({ result }) => result.passed).length,
          meanReferenceTokens: average(results.map(({ result }) => result.referenceTokens)),
          meanSuccessfulReferenceReductionPercent: average(successfulSavings),
        },
      ];
    }),
  );
  const eligible = strategies.filter((strategy) => {
    const total = strategyTotals[strategy];
    return (
      (total.meanPositivePathRecall ?? 0) >= 0.8 &&
      (total.abstentionRate ?? 0) >= 90 &&
      total.safetyPassed === total.safetyCases
    );
  });
  const winner =
    eligible.sort(
      (left, right) =>
        strategyTotals[left].meanReferenceTokens - strategyTotals[right].meanReferenceTokens,
    )[0] ?? null;
  return {
    schemaVersion: 1,
    command: 'bench suite',
    safety: {
      sourcePersisted: false,
      sourceIncludedInResult: false,
      targetPathsIncludedInResult: false,
    },
    tokenizers: {
      directional: tokenEstimator,
      reference: referenceTokenEstimator,
    },
    totals: {
      targets: targets.length,
      cases: allCases.length,
      meanByteEstimateAbsolutePercentError: average(estimatorErrors),
      maximumByteEstimateAbsolutePercentError:
        estimatorErrors.length === 0 ? 0 : Math.max(...estimatorErrors),
      strategies: strategyTotals,
    },
    decision: {
      rule: 'Choose the lowest-token strategy with at least 0.80 positive path recall, 90% negative abstention, and no forbidden-path hits.',
      eligible,
      winner,
    },
    targets,
  };
};
