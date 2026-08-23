import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, appendFile, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { repositorySourceState } from './repo-discovery.js';
import { RepoContextError } from './errors.js';
import { readRepoMap } from './repo-map.js';
import { recordSemanticFeedback } from './semantic-context.js';
import {
  defaultRetrievalPolicy,
  retrieveTaskCandidates,
  selectGatedCandidates,
} from './task-retrieval.js';

const execFileAsync = promisify(execFile);
const calibrationSchemaVersion = 1;
const calibrationEngineVersion = 3;

const rounded = (value) => Number(value.toFixed(3));
const hashValue = (value) => createHash('sha256').update(value).digest('hex');

const gitOutput = async (context, args) => {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: context.rootDirectory,
      maxBuffer: 20 * 1024 * 1024,
    });
    return stdout.trim();
  } catch {
    return '';
  }
};

const cachePath = async (context) => {
  if (context.config.calibration.artifactPath) {
    return isAbsolute(context.config.calibration.artifactPath)
      ? context.config.calibration.artifactPath
      : resolve(context.rootDirectory, context.config.calibration.artifactPath);
  }
  const gitPath = await gitOutput(context, [
    'rev-parse',
    '--git-path',
    'repo-context/calibration.json',
  ]);
  return gitPath
    ? resolve(context.rootDirectory, gitPath)
    : resolve(context.rootDirectory, '.repo-context/calibration.json');
};

const feedbackPath = async (context) => {
  if (context.config.calibration.feedbackPath) {
    return isAbsolute(context.config.calibration.feedbackPath)
      ? context.config.calibration.feedbackPath
      : resolve(context.rootDirectory, context.config.calibration.feedbackPath);
  }
  const gitPath = await gitOutput(context, [
    'rev-parse',
    '--git-path',
    'repo-context/feedback.jsonl',
  ]);
  return gitPath
    ? resolve(context.rootDirectory, gitPath)
    : resolve(context.rootDirectory, '.repo-context/feedback.jsonl');
};

const readOptional = async (path) => {
  try {
    return await readFile(path);
  } catch {
    return Buffer.from('');
  }
};

export const calibrationFingerprint = async (context) => {
  const source = await repositorySourceState(context);
  const [config, map, feedback] = await Promise.all([
    readOptional(context.configPath),
    readOptional(resolve(context.rootDirectory, context.config.mapPath)),
    feedbackPath(context).then(readOptional),
  ]);
  return hashValue(
    JSON.stringify({
      engine: calibrationEngineVersion,
      commit: source.commit,
      dirtyFingerprint: source.commit ? source.dirtyFingerprint : null,
      config: hashValue(config),
      map: hashValue(map),
      feedback: hashValue(feedback),
    }),
  ).slice(0, 24);
};

const pathExists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

const readFeedbackEntries = async (context) => {
  let source;
  try {
    source = await readFile(await feedbackPath(context), 'utf8');
  } catch {
    return [];
  }
  return source
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line);
        return entry?.schemaVersion === 1 &&
          typeof entry.id === 'string' &&
          typeof entry.query === 'string' &&
          Array.isArray(entry.expectedPaths)
          ? [entry]
          : [];
      } catch {
        return [];
      }
    });
};

const normalizedFeedbackPath = async (context, value) => {
  if (typeof value !== 'string' || value.trim() === '' || isAbsolute(value)) return null;
  const absolute = resolve(context.rootDirectory, value);
  const path = relative(context.rootDirectory, absolute).replaceAll('\\', '/');
  if (path === '..' || path.startsWith('../') || !(await pathExists(absolute))) return null;
  const profile = context.config.search.profiles.default;
  const roots = profile.roots ?? context.config.commands.fallbackSearchRoots;
  const ignored = context.config.source.ignoredPaths;
  const inRoot = roots.some((root) => path === root || path.startsWith(`${root}/`));
  const isIgnored = ignored.some((entry) => path === entry || path.startsWith(`${entry}/`));
  return inRoot && !isIgnored ? path : null;
};

export const recordCalibrationFeedback = async (context, query, usefulPaths) => {
  const normalizedQuery = typeof query === 'string' ? query.trim() : '';
  if (!normalizedQuery || !Array.isArray(usefulPaths) || usefulPaths.length === 0) {
    throw new RepoContextError('Feedback requires a query and at least one useful path.', {
      code: 'FEEDBACK_INVALID',
    });
  }
  const expectedPaths = [
    ...new Set(
      (await Promise.all(usefulPaths.map((path) => normalizedFeedbackPath(context, path)))).filter(
        Boolean,
      ),
    ),
  ];
  if (expectedPaths.length !== new Set(usefulPaths).size) {
    throw new RepoContextError(
      'Every useful feedback path must be an existing, searchable repository-relative file.',
      { code: 'FEEDBACK_PATH_INVALID' },
    );
  }
  const id = `feedback-${hashValue(`${normalizedQuery}\0${expectedPaths.join('\0')}`).slice(0, 16)}`;
  const existing = await readFeedbackEntries(context);
  if (existing.some((entry) => entry.id === id)) {
    const semanticLearning = context.config.semantic.enabled
      ? await recordSemanticFeedback(context, normalizedQuery, expectedPaths)
      : null;
    return {
      schemaVersion: 1,
      command: 'feedback record',
      status: 'unchanged',
      storage: 'local',
      usefulFiles: expectedPaths.length,
      ...(semanticLearning ? { semanticLearning } : {}),
    };
  }
  const path = await feedbackPath(context);
  const entry = {
    schemaVersion: 1,
    id,
    recordedAt: new Date().toISOString(),
    query: normalizedQuery,
    expectedPaths,
  };
  try {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  } catch (error) {
    throw new RepoContextError('Unable to write local calibration feedback.', {
      code: 'FEEDBACK_WRITE_FAILED',
      data: { cause: error instanceof Error ? error.message : String(error) },
    });
  }
  const semanticLearning = context.config.semantic.enabled
    ? await recordSemanticFeedback(context, normalizedQuery, expectedPaths)
    : null;
  return {
    schemaVersion: 1,
    command: 'feedback record',
    status: 'recorded',
    storage: 'local',
    usefulFiles: expectedPaths.length,
    ...(semanticLearning ? { semanticLearning } : {}),
  };
};

const feedbackCases = async (context, maximum) => {
  const entries = await readFeedbackEntries(context);
  return entries
    .slice(-maximum)
    .reverse()
    .map((entry) => ({
      id: entry.id,
      kind: 'positive',
      query: entry.query,
      expectedPaths: entry.expectedPaths,
      source: 'local-feedback',
    }));
};

const historyCases = async (context, maximum) => {
  const output = await gitOutput(context, [
    'log',
    `-${Math.max(maximum * 3, 20)}`,
    '--format=%x1e%s',
    '--name-only',
    '--no-renames',
  ]);
  if (!output) return [];
  const profile = context.config.search.profiles.default;
  const roots = profile.roots ?? context.config.commands.fallbackSearchRoots;
  const ignored = context.config.source.ignoredPaths;
  const cases = [];
  for (const record of output.split('\x1e').filter(Boolean)) {
    const [query, ...rawPaths] = record
      .split('\n')
      .map((value) => value.trim())
      .filter(Boolean);
    if (!query || query.split(/\s+/).length < 2) continue;
    const expectedPaths = [];
    for (const path of [...new Set(rawPaths)]) {
      const inRoot = roots.some((root) => path === root || path.startsWith(`${root}/`));
      const isIgnored = ignored.some((entry) => path === entry || path.startsWith(`${entry}/`));
      if (inRoot && !isIgnored && (await pathExists(resolve(context.rootDirectory, path)))) {
        expectedPaths.push(path);
      }
    }
    if (expectedPaths.length === 0) continue;
    cases.push({
      id: `history-${hashValue(`${query}\0${expectedPaths.join('\0')}`).slice(0, 12)}`,
      kind: 'positive',
      query,
      expectedPaths,
      source: 'git-history',
    });
    if (cases.length >= maximum) break;
  }
  return cases;
};

const mapCases = async (context, maximum) => {
  let map;
  try {
    map = await readRepoMap(context);
  } catch {
    return [];
  }
  const positives = (map.concepts ?? []).flatMap((concept) => {
    const expectedPaths = concept.entryPoints ?? [];
    if (expectedPaths.length === 0) return [];
    return [
      {
        id: `map-${concept.id}`,
        kind: 'positive',
        query: concept.id.replaceAll('-', ' '),
        expectedPaths,
        source: 'repository-map',
      },
    ];
  });
  const concepts = (map.concepts ?? []).map(({ id }) => id.replaceAll('-', ' '));
  const negatives = [];
  for (let index = 0; index + 1 < concepts.length; index += 2) {
    negatives.push({
      id: `cross-concept-${index}`,
      kind: 'negative',
      query: `${concepts[index]} ${concepts[index + 1]}`,
      expectedPaths: [],
      source: 'synthetic-cross-concept',
    });
  }
  negatives.push({
    id: 'synthetic-absent',
    kind: 'negative',
    query: `zxqv${hashValue(context.rootDirectory).slice(0, 10)}`,
    expectedPaths: [],
    source: 'synthetic-absent',
  });
  return [...positives, ...negatives].slice(0, maximum);
};

export const generateCalibrationCorpus = async (context, options = {}) => {
  const maximumCases = options.maximumCases ?? context.config.calibration.maximumCases;
  const mapMaximum = Math.max(2, Math.floor(maximumCases / 2));
  const [feedback, mapped, historical] = await Promise.all([
    feedbackCases(context, maximumCases),
    mapCases(context, mapMaximum),
    historyCases(context, maximumCases - mapMaximum),
  ]);
  const deduplicated = new Map();
  for (const entry of [...feedback, ...mapped, ...historical]) {
    const key = `${entry.kind}\0${entry.query}`;
    if (!deduplicated.has(key)) deduplicated.set(key, entry);
  }
  return [...deduplicated.values()].slice(0, maximumCases);
};

export const placeboCalibrationCorpus = (cases) => {
  const positives = cases.filter(({ kind }) => kind === 'positive');
  if (positives.length < 2) {
    throw new RepoContextError('A placebo calibration requires at least two positive cases.', {
      code: 'PLACEBO_CONTROL_UNAVAILABLE',
    });
  }
  const overlaps = (left, right) => {
    const paths = new Set(left);
    return right.some((path) => paths.has(path));
  };
  const assignments = Array(positives.length).fill(-1);
  const used = new Set();
  const assign = (index) => {
    if (index === positives.length) return true;
    for (let offset = 1; offset < positives.length; offset += 1) {
      const candidate = (index + offset) % positives.length;
      if (
        used.has(candidate) ||
        overlaps(positives[index].expectedPaths, positives[candidate].expectedPaths)
      ) {
        continue;
      }
      assignments[index] = candidate;
      used.add(candidate);
      if (assign(index + 1)) return true;
      used.delete(candidate);
      assignments[index] = -1;
    }
    return false;
  };
  if (!assign(0)) {
    throw new RepoContextError(
      'Unable to construct a placebo calibration without overlapping gold paths.',
      { code: 'PLACEBO_CONTROL_UNAVAILABLE' },
    );
  }
  let index = 0;
  return cases.map((entry) => {
    if (entry.kind !== 'positive') return entry;
    const expectedPaths = positives[assignments[index]].expectedPaths;
    index += 1;
    return { ...entry, expectedPaths, source: `${entry.source}-placebo` };
  });
};

const policyGrid = () => {
  const policies = [];
  const rankingProfiles = [
    { pathSignalBoost: 0, mapSignalBoost: 0 },
    { pathSignalBoost: 6, mapSignalBoost: 2 },
    { pathSignalBoost: 2, mapSignalBoost: 6 },
  ];
  for (const minimumCoverage of [0.5, 0.6, 0.7, 0.8]) {
    for (const minimumScore of [6, 8, 10, 12]) {
      for (const maximumFiles of [3, 5, 8]) {
        for (const requirePathSignal of [true, false]) {
          for (const ranking of rankingProfiles) {
            policies.push({
              ...defaultRetrievalPolicy,
              ...ranking,
              minimumCoverage,
              minimumScore,
              maximumFiles,
              requirePathSignal,
            });
          }
        }
      }
    }
  }
  return policies;
};

const splitCases = (cases) => {
  const splitKind = (kind) => {
    const entries = cases
      .filter((entry) => entry.kind === kind)
      .sort((left, right) => hashValue(left.id).localeCompare(hashValue(right.id)));
    const validationCount = entries.length >= 2 ? Math.max(1, Math.floor(entries.length * 0.2)) : 0;
    return {
      train: entries.slice(validationCount),
      validation: entries.slice(0, validationCount),
    };
  };
  const positive = splitKind('positive');
  const negative = splitKind('negative');
  return {
    train: [...positive.train, ...negative.train],
    validation: [...positive.validation, ...negative.validation],
  };
};

const metricsFor = (evidence, policy) => {
  const results = evidence.map(({ entry, retrieval }) => {
    const candidates = selectGatedCandidates(
      retrieval.candidates,
      retrieval.plan,
      retrieval.mapEvidence.exactConcepts,
      policy,
    );
    const selectedPaths = new Set(candidates.map(({ path }) => path));
    const expectedPaths = [...new Set(entry.expectedPaths)];
    const hits = expectedPaths.filter((path) => selectedPaths.has(path)).length;
    const pathRecall =
      entry.kind === 'positive' && expectedPaths.length > 0 ? hits / expectedPaths.length : null;
    return {
      kind: entry.kind,
      pathRecall,
      anyHit: (pathRecall ?? 0) > 0,
      abstained: candidates.length === 0,
      files: candidates.length,
    };
  });
  const positives = results.filter(({ kind }) => kind === 'positive');
  const negatives = results.filter(({ kind }) => kind === 'negative');
  return {
    cases: results.length,
    positiveCases: positives.length,
    positiveRecall:
      positives.length === 0
        ? null
        : rounded(
            positives.reduce((total, { pathRecall }) => total + pathRecall, 0) / positives.length,
          ),
    positiveAnyHitRate:
      positives.length === 0
        ? null
        : rounded(positives.filter(({ anyHit }) => anyHit).length / positives.length),
    negativeCases: negatives.length,
    negativeAbstention:
      negatives.length === 0
        ? null
        : rounded(negatives.filter(({ abstained }) => abstained).length / negatives.length),
    meanSelectedFiles:
      results.length === 0
        ? 0
        : rounded(results.reduce((total, { files }) => total + files, 0) / results.length),
  };
};

const meetsThresholds = (metrics, config) =>
  (metrics.positiveRecall ?? 0) >= config.minimumPositiveRecall &&
  (metrics.negativeAbstention ?? 0) >= config.minimumNegativeAbstention;

export const optimizeRetrievalPolicy = (trainEvidence, validationEvidence, config) => {
  const scored = policyGrid()
    .map((policy) => ({
      policy,
      train: metricsFor(trainEvidence, policy),
    }))
    .sort((left, right) => {
      const leftEligible = meetsThresholds(left.train, config);
      const rightEligible = meetsThresholds(right.train, config);
      return (
        Number(rightEligible) - Number(leftEligible) ||
        (right.train.positiveRecall ?? 0) - (left.train.positiveRecall ?? 0) ||
        (right.train.negativeAbstention ?? 0) - (left.train.negativeAbstention ?? 0) ||
        left.train.meanSelectedFiles - right.train.meanSelectedFiles
      );
    });
  const winner = scored[0];
  const validation = metricsFor(validationEvidence, winner.policy);
  const validationHasBothKinds = validation.positiveCases > 0 && validation.negativeCases > 0;
  return {
    policy: winner.policy,
    train: winner.train,
    validation,
    adopted:
      meetsThresholds(winner.train, config) &&
      validationHasBothKinds &&
      meetsThresholds(validation, config),
    policiesEvaluated: scored.length,
  };
};

const evidenceFor = async (context, cases) => {
  const evidence = [];
  for (const entry of cases) {
    const retrieval = await retrieveTaskCandidates(context, entry.query, {
      mapAssisted: true,
      gated: false,
      limit: context.config.search.profiles.default.limit ?? 40,
    });
    evidence.push({ entry, retrieval });
  }
  return evidence;
};

export const readCalibration = async (context, options = {}) => {
  const path = await cachePath(context);
  let cached;
  try {
    cached = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return { available: false, fresh: false, reason: 'missing', storage: 'local' };
  }
  const fingerprint = await calibrationFingerprint(context);
  const ageHours = (Date.now() - Date.parse(cached.calibratedAt)) / 3_600_000;
  const compatible =
    cached.schemaVersion === calibrationSchemaVersion &&
    cached.engineVersion === calibrationEngineVersion;
  const matchesRepository = cached.fingerprint === fingerprint;
  const maximumAgeHours = options.maximumAgeHours ?? context.config.calibration.maximumAgeHours;
  const fresh = compatible && matchesRepository && ageHours <= maximumAgeHours;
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
    policy:
      compatible && matchesRepository
        ? cached.adopted
          ? cached.policy
          : defaultRetrievalPolicy
        : null,
    metrics: cached.metrics,
  };
};

export const clearCalibrationCache = async (context) => {
  const path = await cachePath(context);
  try {
    await unlink(path);
    return {
      schemaVersion: 1,
      command: 'cache clean',
      status: 'removed',
      storage: 'local',
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        schemaVersion: 1,
        command: 'cache clean',
        status: 'missing',
        storage: 'local',
      };
    }
    throw new RepoContextError('Unable to remove the local calibration cache.', {
      code: 'CALIBRATION_CACHE_CLEAR_FAILED',
      data: { cause: error instanceof Error ? error.message : String(error) },
    });
  }
};

export const calibrateRepository = async (context, options = {}) => {
  if (options.ifStale) {
    const current = await readCalibration(context, {
      maximumAgeHours: options.maximumAgeHours,
    });
    if (current.fresh) {
      return {
        schemaVersion: 1,
        command: 'calibrate',
        status: 'unchanged',
        calibration: current,
      };
    }
  }
  const generatedCases = await generateCalibrationCorpus(context, options);
  const cases = options.placebo ? placeboCalibrationCorpus(generatedCases) : generatedCases;
  const split = splitCases(cases);
  const [trainEvidence, validationEvidence] = await Promise.all([
    evidenceFor(context, split.train),
    evidenceFor(context, split.validation),
  ]);
  const optimized = optimizeRetrievalPolicy(
    trainEvidence,
    validationEvidence,
    context.config.calibration,
  );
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
        sources: Object.fromEntries(
          [...new Set(cases.map(({ source }) => source))].map((source) => [
            source,
            cases.filter((entry) => entry.source === source).length,
          ]),
        ),
      },
      train: optimized.train,
      validation: optimized.validation,
      policiesEvaluated: optimized.policiesEvaluated,
      placebo: Boolean(options.placebo),
    },
  };
  if (options.persist === false) {
    return {
      schemaVersion: 1,
      command: 'calibrate',
      status: optimized.adopted ? 'adopted' : 'fallback',
      storage: 'memory',
      policy: optimized.adopted ? optimized.policy : defaultRetrievalPolicy,
      metrics: artifact.metrics,
    };
  }
  const path = await cachePath(context);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    throw new RepoContextError('Unable to write the local calibration cache.', {
      code: 'CALIBRATION_CACHE_WRITE_FAILED',
      data: { cause: error instanceof Error ? error.message : String(error) },
    });
  }
  return {
    schemaVersion: 1,
    command: 'calibrate',
    status: optimized.adopted ? 'adopted' : 'fallback',
    storage: 'local',
    policy: optimized.adopted ? optimized.policy : defaultRetrievalPolicy,
    metrics: artifact.metrics,
  };
};
