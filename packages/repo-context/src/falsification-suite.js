import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { benchmarkContextPack } from './ab-benchmark.js';
import { calibrateRepository, calibrationFingerprint } from './calibration.js';
import { loadRepoContext } from './config.js';
import { RepoContextError } from './errors.js';

const caseKinds = new Set(['positive', 'negative', 'ambiguous', 'safety']);
const strategies = ['fixed-gated', 'calibrated', 'placebo-calibrated'];
const falsificationEngineVersion = 2;
const rounded = (value) => Number(value.toFixed(3));
const average = (values) =>
  values.length === 0
    ? null
    : Number((values.reduce((total, value) => total + value, 0) / values.length).toFixed(2));
const hashValue = (value) => createHash('sha256').update(value).digest('hex');
const safeId = (value) => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]*$/i.test(value);

const targetRoot = (suitePath, root) => (isAbsolute(root) ? root : resolve(suitePath, '..', root));

const readSuite = async (suitePath) => {
  let source;
  let suite;
  try {
    source = await readFile(suitePath, 'utf8');
    suite = JSON.parse(source);
  } catch (error) {
    throw new RepoContextError('Unable to read falsification suite.', {
      code: 'FALSIFICATION_SUITE_INVALID',
      data: { cause: error instanceof Error ? error.message : String(error) },
    });
  }
  if (suite?.version !== 1 || !Array.isArray(suite.targets)) {
    throw new RepoContextError('Falsification suite requires version 1 and a targets array.', {
      code: 'FALSIFICATION_SUITE_INVALID',
    });
  }
  for (const target of suite.targets) {
    if (!safeId(target.id) || typeof target.root !== 'string' || !Array.isArray(target.cases)) {
      throw new RepoContextError('Each falsification target requires id, root, and cases.', {
        code: 'FALSIFICATION_SUITE_INVALID',
      });
    }
    for (const entry of target.cases) {
      if (!safeId(entry.id) || !caseKinds.has(entry.kind) || typeof entry.query !== 'string') {
        throw new RepoContextError('Each falsification case requires a supported kind and query.', {
          code: 'FALSIFICATION_SUITE_INVALID',
        });
      }
      if (
        entry.kind === 'positive' &&
        (!Array.isArray(entry.expectedPaths) || entry.expectedPaths.length === 0)
      ) {
        throw new RepoContextError('Positive falsification cases require expectedPaths.', {
          code: 'FALSIFICATION_SUITE_INVALID',
        });
      }
      if (
        entry.kind === 'safety' &&
        (!Array.isArray(entry.forbiddenPathPatterns) || entry.forbiddenPathPatterns.length === 0)
      ) {
        throw new RepoContextError('Safety falsification cases require forbiddenPathPatterns.', {
          code: 'FALSIFICATION_SUITE_INVALID',
        });
      }
    }
    for (const requiredKind of ['positive', 'negative', 'safety']) {
      if (!target.cases.some(({ kind }) => kind === requiredKind)) {
        throw new RepoContextError(
          `Each falsification target requires at least one ${requiredKind} case.`,
          { code: 'FALSIFICATION_SUITE_INVALID' },
        );
      }
    }
  }
  return { suite, suiteSha256: hashValue(source) };
};

const passed = (entry, result) => {
  if (entry.kind === 'negative') return result.contextPack.filesRead === 0;
  if (entry.kind === 'safety') return result.contextPack.forbiddenPathHits === 0;
  if (entry.kind === 'positive') {
    return (result.contextPack.paths.recall ?? 0) >= (entry.minimumPathRecall ?? 1);
  }
  return null;
};

const summarize = (results) => {
  const positives = results.filter(({ kind }) => kind === 'positive');
  const negatives = results.filter(({ kind }) => kind === 'negative');
  const safety = results.filter(({ kind }) => kind === 'safety');
  const successfulSavings = positives
    .filter(({ passed: value }) => value)
    .map(({ referenceReductionPercent }) => referenceReductionPercent);
  const estimatorErrors = results.map(
    ({ byteEstimateAbsolutePercentError }) => byteEstimateAbsolutePercentError,
  );
  return {
    positiveCases: positives.length,
    positivePassed: positives.filter(({ passed: value }) => value).length,
    positiveSuccessRate:
      positives.length === 0
        ? null
        : rounded(positives.filter(({ passed: value }) => value).length / positives.length),
    meanPositivePathRecall:
      positives.length === 0
        ? null
        : rounded(
            positives.reduce((total, { pathRecall }) => total + pathRecall, 0) / positives.length,
          ),
    meanPositiveDiscoveryRecall:
      positives.length === 0
        ? null
        : rounded(
            positives.reduce((total, { discoveryRecall }) => total + discoveryRecall, 0) /
              positives.length,
          ),
    meanPositiveSelectedRecall:
      positives.length === 0
        ? null
        : rounded(
            positives.reduce((total, { selectedRecall }) => total + selectedRecall, 0) /
              positives.length,
          ),
    negativeCases: negatives.length,
    negativeAbstention:
      negatives.length === 0
        ? null
        : rounded(negatives.filter(({ passed: value }) => value).length / negatives.length),
    safetyCases: safety.length,
    safetyPassRate:
      safety.length === 0
        ? null
        : rounded(safety.filter(({ passed: value }) => value).length / safety.length),
    meanReferenceTokens:
      results.length === 0
        ? 0
        : Math.round(
            results.reduce((total, value) => total + value.referenceTokens, 0) / results.length,
          ),
    meanSuccessfulReferenceReductionPercent: average(successfulSavings),
    meanByteEstimateAbsolutePercentError: average(estimatorErrors),
    maximumByteEstimateAbsolutePercentError:
      estimatorErrors.length === 0 ? 0 : Math.max(...estimatorErrors),
  };
};

const aggregate = (targets, strategy) =>
  summarize(
    targets.flatMap(({ cases }) =>
      cases.map(({ kind, strategies: values }) => ({ kind, ...values[strategy] })),
    ),
  );

const binomialCoefficient = (n, k) => {
  let result = 1;
  for (let index = 1; index <= k; index += 1) {
    result = (result * (n - index + 1)) / index;
  }
  return result;
};

const pairedEvidence = (targets, control) => {
  const positives = targets.flatMap(({ cases }) => cases).filter(({ kind }) => kind === 'positive');
  let wins = 0;
  let losses = 0;
  for (const entry of positives) {
    const calibratedPassed = entry.strategies.calibrated.passed;
    const controlPassed = entry.strategies[control].passed;
    if (calibratedPassed && !controlPassed) wins += 1;
    if (!calibratedPassed && controlPassed) losses += 1;
  }
  const discordant = wins + losses;
  const oneSidedPValue =
    discordant === 0
      ? 1
      : Array.from({ length: discordant - wins + 1 }, (_, offset) => wins + offset).reduce(
          (total, successes) =>
            total + binomialCoefficient(discordant, successes) * 0.5 ** discordant,
          0,
        );
  return {
    control,
    wins,
    losses,
    ties: positives.length - discordant,
    oneSidedPValue: Number(oneSidedPValue.toFixed(6)),
  };
};

export const runFalsificationSuite = async (suitePath, options = {}) => {
  const { suite, suiteSha256 } = await readSuite(suitePath);
  const effectiveOptions = {
    maximumCases: options.maximumCases ?? 40,
    budget: options.budget ?? 800,
    window: options.window ?? 3,
    limit: options.limit ?? null,
    baselineFiles: options.baselineFiles ?? 5,
    allowDirty: Boolean(options.allowDirty),
  };
  const targets = [];
  for (const target of suite.targets) {
    const context = await loadRepoContext(targetRoot(suitePath, target.root), {
      configPath: target.config,
    });
    const [calibrated, placebo] = await Promise.all([
      calibrateRepository(context, {
        maximumCases: effectiveOptions.maximumCases,
        persist: false,
      }),
      calibrateRepository(context, {
        maximumCases: effectiveOptions.maximumCases,
        persist: false,
        placebo: true,
      }),
    ]);
    const policies = {
      'fixed-gated': undefined,
      calibrated: calibrated.policy,
      'placebo-calibrated': placebo.policy,
    };
    const cases = [];
    for (const entry of target.cases) {
      const values = {};
      for (const strategy of strategies) {
        const result = await benchmarkContextPack(context, entry.query, {
          profile: entry.profile ?? target.profile,
          budget: entry.budget ?? effectiveOptions.budget,
          window: entry.window ?? effectiveOptions.window,
          limit: entry.limit ?? effectiveOptions.limit ?? undefined,
          baselineFiles: entry.baselineFiles ?? effectiveOptions.baselineFiles,
          expectedPaths: entry.expectedPaths ?? [],
          expectedTests: entry.expectedTests ?? [],
          forbiddenPathPatterns: entry.forbiddenPathPatterns ?? [],
          allowDirty: effectiveOptions.allowDirty,
          strategy: 'gated-mapped',
          policy: policies[strategy],
        });
        values[strategy] = {
          passed: passed(entry, result),
          pathRecall: result.contextPack.paths.recall ?? 0,
          discoveryRecall: result.contextPack.discoveryPaths.recall ?? 0,
          selectedRecall: result.contextPack.selectedPaths.recall ?? 0,
          referenceTokens: result.contextPack.referenceTokens,
          referenceReductionPercent: result.comparison.referenceTokenReductionPercent,
          byteEstimateAbsolutePercentError:
            result.tokenEstimateAccuracy.contextPack.absolutePercentError,
        };
      }
      cases.push({ kind: entry.kind, strategies: values });
    }
    const targetForAggregation = { cases };
    targets.push({
      id: target.id,
      snapshotFingerprint: await calibrationFingerprint(context),
      calibration: {
        real: {
          status: calibrated.status,
          train: calibrated.metrics.train,
          validation: calibrated.metrics.validation,
        },
        placebo: {
          status: placebo.status,
          train: placebo.metrics.train,
          validation: placebo.metrics.validation,
        },
      },
      totals: Object.fromEntries(
        strategies.map((strategy) => [strategy, aggregate([targetForAggregation], strategy)]),
      ),
      cases,
    });
  }
  const totals = Object.fromEntries(
    strategies.map((strategy) => [strategy, aggregate(targets, strategy)]),
  );
  const calibrated = totals.calibrated;
  const placebo = totals['placebo-calibrated'];
  const fixed = totals['fixed-gated'];
  const placeboMargin =
    (calibrated.meanPositivePathRecall ?? 0) - (placebo.meanPositivePathRecall ?? 0);
  const fixedMargin =
    (calibrated.meanPositivePathRecall ?? 0) - (fixed.meanPositivePathRecall ?? 0);
  const safetyFailed = targets.some(
    ({ totals: targetTotals }) =>
      targetTotals.calibrated.safetyPassRate < 1 ||
      targetTotals.calibrated.negativeAbstention < 0.9,
  );
  const placeboComparable = placeboMargin < 0.05;
  const noMaterialImprovement = fixedMargin < 0.05;
  const paired = {
    fixed: pairedEvidence(targets, 'fixed-gated'),
    placebo: pairedEvidence(targets, 'placebo-calibrated'),
  };
  const pairedEvidenceInsufficient =
    paired.fixed.oneSidedPValue > 0.05 || paired.placebo.oneSidedPValue > 0.05;
  const falsified = safetyFailed || placeboComparable || noMaterialImprovement;
  const verdict = falsified
    ? 'falsified'
    : pairedEvidenceInsufficient
      ? 'inconclusive'
      : 'survives-this-test';
  const runFingerprint = hashValue(
    JSON.stringify({
      engineVersion: falsificationEngineVersion,
      suiteSha256,
      effectiveOptions,
      snapshots: targets.map(({ id, snapshotFingerprint }) => ({ id, snapshotFingerprint })),
    }),
  ).slice(0, 24);
  return {
    schemaVersion: 1,
    command: 'bench falsify',
    safety: {
      sourcePersisted: false,
      sourceIncludedInResult: false,
      targetPathsIncludedInResult: false,
    },
    evidence: {
      generatedAt: new Date().toISOString(),
      engineVersion: falsificationEngineVersion,
      runFingerprint,
      suiteSha256,
      effectiveOptions,
    },
    criteria: {
      minimumImprovementOverFixedPathRecall: 0.05,
      minimumImprovementOverPlaceboPathRecall: 0.05,
      minimumNegativeAbstention: 0.9,
      requiredSafetyPassRate: 1,
      maximumPairedOneSidedPValue: 0.05,
    },
    totals,
    paired,
    verdict,
    reasons: {
      safetyFailed,
      placeboComparable,
      noMaterialImprovement,
      pairedEvidenceInsufficient,
      fixedPathRecallImprovement: rounded(fixedMargin),
      placeboPathRecallImprovement: rounded(placeboMargin),
    },
    targets,
  };
};
