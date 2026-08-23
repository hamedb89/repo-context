import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

import { codexGuardThresholds } from './codex-guard.js';
import { RepoContextError } from './errors.js';

export const defaultConfig = Object.freeze({
  schemaVersion: 1,
  mapPath: 'docs/architecture/repo-map.json',
  context: { traceName: '.context.json', artifactPath: '.f/repo-map.json', required: false },
  diagnostics: { artifactPath: '.repo-context/diagnostics.jsonl' },
  workspace: {
    roots: ['apps', 'packages'],
    localPackagePrefixes: [],
    nativeBoundaries: [{ path: 'apps/ios', manifest: 'project.yml' }],
  },
  markers: { prefix: 'repo' },
  source: { ignoredPaths: [] },
  search: {
    profiles: {
      default: {
        roots: ['apps', 'packages', 'docs'],
        ignoredPaths: [],
        limit: 40,
      },
    },
  },
  usage: {
    artifactPath: '.repo-context/usage.jsonl',
    baselineProfile: 'default',
  },
  codex: {
    guard: {
      warning: codexGuardThresholds.warning,
      critical: codexGuardThresholds.critical,
    },
  },
  commands: {
    invocation: 'repo-context',
    runner: 'npm',
    mapInspect: '{invocation} map inspect {domain} --json',
    mapCheck: '{invocation} map check --json',
    fallbackSearchRoots: ['apps', 'packages', 'docs'],
    fallbackTest: null,
    testsByWorkspace: {},
    testsByDomain: {},
    verificationRules: [],
  },
  benchmark: {
    artifactDirectory: '.repo-context/benchmarks',
    baselinePath: null,
    scenarios: [],
  },
  calibration: {
    artifactPath: null,
    feedbackPath: null,
    auto: false,
    maximumAgeHours: 24,
    maximumCases: 40,
    minimumPositiveRecall: 0.8,
    minimumNegativeAbstention: 0.9,
  },
  semantic: {
    enabled: false,
    artifactPath: null,
    maximumTokens: 260,
    maximumEntities: 14,
    maximumDepth: 2,
    maximumSeeds: 3,
    maximumViews: 128,
    maximumMemoryEntries: 256,
    learning: 'passive',
  },
});

const merge = (base, override) => ({
  ...base,
  ...override,
  workspace: { ...base.workspace, ...override.workspace },
  context: { ...base.context, ...override.context },
  diagnostics: { ...base.diagnostics, ...override.diagnostics },
  markers: { ...base.markers, ...override.markers },
  source: { ...base.source, ...override.source },
  search: {
    ...base.search,
    ...override.search,
    profiles: { ...base.search.profiles, ...override.search?.profiles },
  },
  usage: { ...base.usage, ...override.usage },
  codex: {
    ...base.codex,
    ...override.codex,
    guard: {
      ...base.codex.guard,
      ...override.codex?.guard,
      warning: {
        ...base.codex.guard.warning,
        ...override.codex?.guard?.warning,
      },
      critical: {
        ...base.codex.guard.critical,
        ...override.codex?.guard?.critical,
      },
    },
  },
  commands: { ...base.commands, ...override.commands },
  benchmark: { ...base.benchmark, ...override.benchmark },
  calibration: { ...base.calibration, ...override.calibration },
  semantic: { ...base.semantic, ...override.semantic },
});

export const loadRepoContext = async (rootDirectory, options = {}) => {
  const absoluteRoot = resolve(rootDirectory);
  const requested = options.configPath ?? 'repo-context.json';
  const configPath = isAbsolute(requested) ? requested : resolve(absoluteRoot, requested);
  let override = {};
  try {
    override = JSON.parse(await readFile(configPath, 'utf8'));
  } catch (error) {
    if (options.configPath || error?.code !== 'ENOENT') {
      throw new RepoContextError(`Unable to read repository context config at ${configPath}.`, {
        code: 'CONFIG_INVALID',
        data: { configPath, cause: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  const config = merge(defaultConfig, override);
  if (config.schemaVersion !== 1) {
    throw new RepoContextError('Unsupported repository context configuration.', {
      code: 'CONFIG_VERSION_UNSUPPORTED',
      data: { expected: 1, actual: config.schemaVersion },
    });
  }
  return { rootDirectory: absoluteRoot, config, configPath };
};
