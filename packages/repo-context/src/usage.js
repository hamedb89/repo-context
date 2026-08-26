import { execFile } from 'node:child_process';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

import { countReferenceTokens, estimateTextTokens } from './output.js';

const execFileAsync = promisify(execFile);

const searchProfile = (context) =>
  context.config.search.profiles[context.config.usage.baselineProfile] ??
  context.config.search.profiles.default;

const profileDetails = (context) => {
  const profile = searchProfile(context);
  const ignoredPaths = [
    ...new Set([...context.config.source.ignoredPaths, ...(profile.ignoredPaths ?? [])]),
  ];
  const globs = [
    ...ignoredPaths.flatMap((path) => ['-g', `!${path}`, '-g', `!${path}/**`]),
    ...(profile.include ?? []).flatMap((glob) => ['-g', glob]),
    ...(profile.exclude ?? []).flatMap((glob) => ['-g', `!${glob}`]),
  ];
  return {
    profile,
    globs,
    roots: profile.roots ?? context.config.commands.fallbackSearchRoots,
  };
};

const runRg = async (context, args) => {
  try {
    const { stdout } = await execFileAsync('rg', args, {
      cwd: context.rootDirectory,
      maxBuffer: 30 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (error?.code === 1) return error.stdout ?? '';
    throw error;
  }
};

const unavailable = (reason) => ({ available: false, reason });

const legacyBaseline = async (context, receipt, details) => {
  let paths = [];
  try {
    const stdout = await runRg(context, ['--files', ...details.globs, ...details.roots]);
    paths = stdout.split('\n').filter(Boolean);
  } catch {
    return unavailable('ripgrep could not enumerate configured search roots');
  }
  let bytes = 0;
  for (const path of paths) {
    try {
      bytes += (await readFile(resolve(context.rootDirectory, path))).byteLength;
    } catch {
      // Files that disappear during measurement do not invalidate the receipt.
    }
  }
  const estimatedRepositoryTokens = Math.ceil(bytes / 4);
  const estimatedCoreReceiptTokens = estimateTextTokens(JSON.stringify(receipt));
  return {
    baseline: 'configured-search-roots-v1',
    kind: 'whole-search-roots',
    available: true,
    profile: context.config.usage.baselineProfile,
    filesMeasured: paths.length,
    estimatedRepositoryTokens,
    estimatedCoreReceiptTokens,
    estimatedTokensSaved: Math.max(estimatedRepositoryTokens - estimatedCoreReceiptTokens, 0),
    exact: false,
  };
};

const queryForReceipt = (receipt) =>
  receipt?.command === 'context' && typeof receipt?.data?.subject === 'string'
    ? receipt.data.subject.trim()
    : '';

const queryTokens = (query) => [
  ...new Set(query.toLowerCase().match(/[a-z0-9][a-z0-9_-]*/g) ?? []),
];

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const parseMatches = (stdout) =>
  stdout
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const match = /^(.*?):(\d+):(.*)$/.exec(line);
      return match ? [{ path: match[1], line: Number(match[2]), text: match[3] }] : [];
    });

const searchArgs = (details, pattern, fixedStrings) => [
  '-n',
  '-i',
  '--no-heading',
  '--color',
  'never',
  '--max-count',
  '20',
  ...(fixedStrings ? ['--fixed-strings'] : []),
  ...details.globs,
  '--',
  pattern,
  ...details.roots,
];

const transcriptTokens = (args, stdout) =>
  countReferenceTokens(
    JSON.stringify({
      command: 'rg',
      args,
      stdout,
    }),
  );

const targetedBaseline = async (context, receipt, details) => {
  const query = queryForReceipt(receipt);
  if (!query)
    return unavailable('targeted-rg-v1 requires a successful context receipt with a query subject');
  const tokens = queryTokens(query);
  if (tokens.length === 0) return unavailable('targeted-rg-v1 query has no usable tokens');

  const phraseArgs = searchArgs(details, query, true);
  const tokenPattern = `(?:${tokens.map(escapeRegExp).join('|')})`;
  const tokenArgs = searchArgs(details, tokenPattern, false);
  let phraseOutput;
  let tokenOutput;
  try {
    [phraseOutput, tokenOutput] = await Promise.all([
      runRg(context, phraseArgs),
      runRg(context, tokenArgs),
    ]);
  } catch {
    return unavailable('ripgrep could not run targeted-rg-v1 searches');
  }

  const candidates = new Map();
  const addMatches = (matches, weight) => {
    for (const match of matches) {
      const candidate = candidates.get(match.path) ?? { path: match.path, score: 0 };
      candidate.score += weight;
      candidates.set(match.path, candidate);
    }
  };
  addMatches(parseMatches(phraseOutput), 4);
  addMatches(parseMatches(tokenOutput), 1);

  const ranked = [...candidates.values()].sort(
    (left, right) => right.score - left.score || left.path.localeCompare(right.path),
  );
  const selected = [];
  let referenceWholeFileTokens = 0;
  for (const candidate of ranked) {
    if (selected.length >= 3) break;
    try {
      const content = await readFile(resolve(context.rootDirectory, candidate.path), 'utf8');
      selected.push(candidate.path);
      referenceWholeFileTokens += countReferenceTokens(content);
    } catch {
      // A file that became unreadable after ripgrep matched it cannot be read by the model.
    }
  }

  const referenceSearchTokens =
    transcriptTokens(phraseArgs, phraseOutput) + transcriptTokens(tokenArgs, tokenOutput);
  const referenceWorkflowTokens = referenceSearchTokens + referenceWholeFileTokens;
  const referenceCoreReceiptTokens = countReferenceTokens(JSON.stringify(receipt));
  const referenceTokensSaved = referenceWorkflowTokens - referenceCoreReceiptTokens;
  return {
    baseline: 'targeted-rg-v1',
    kind: 'modeled',
    available: true,
    profile: context.config.usage.baselineProfile,
    assumptions: {
      searches: ['literal-phrase', 'any-query-token'],
      literalMatchWeight: 4,
      perFileMatchLimit: 20,
      wholeFileReads: 3,
    },
    tokenCount: tokens.length,
    filesMatched: ranked.length,
    filesRead: selected.length,
    referenceSearchTokens,
    referenceWholeFileTokens,
    referenceWorkflowTokens,
    referenceCoreReceiptTokens,
    referenceTokensSaved,
    referenceTokenReductionPercent:
      referenceWorkflowTokens === 0 ? 0 : (referenceTokensSaved / referenceWorkflowTokens) * 100,
  };
};

export const measureRepositorySavings = async (context, receipt) => {
  const details = profileDetails(context);
  const [wholeSearchRoots, targetedRg] = await Promise.all([
    legacyBaseline(context, receipt, details),
    targetedBaseline(context, receipt, details),
  ]);
  return {
    schemaVersion: 2,
    baselines: {
      'configured-search-roots-v1': wholeSearchRoots,
      'targeted-rg-v1': targetedRg,
    },
  };
};

export const recordRepositorySavings = async (context, entry) => {
  const path = resolve(context.rootDirectory, context.config.usage.artifactPath);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(
    path,
    `${JSON.stringify({
      recordedAt: new Date().toISOString(),
      ...entry,
    })}\n`,
  );
  return path;
};

const usageNumberKeys = [
  'requestTokens',
  'responseTokens',
  'referenceTokens',
  'selectedFiles',
  'discoveredFiles',
];

const usagePath = (context) => resolve(context.rootDirectory, context.config.usage.artifactPath);

const emptyUsageTotals = () =>
  Object.fromEntries(
    [...usageNumberKeys, 'commands', 'recordedEntries', 'cacheHits'].map((key) => [key, 0]),
  );

const readUsageEntries = async (context) => {
  let content;
  try {
    content = await readFile(usagePath(context), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return content
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const entry = JSON.parse(line);
        return entry && typeof entry === 'object' ? [entry] : [];
      } catch {
        return [];
      }
    });
};

export const summarizeRepositoryUsage = async (context, options = {}) => {
  const entries = await readUsageEntries(context);
  const totals = emptyUsageTotals();
  const byCommand = new Map();
  const repeatedPaths = new Map();
  for (const entry of entries) {
    totals.recordedEntries += 1;
    totals.commands += 1;
    for (const key of usageNumberKeys) totals[key] += Number(entry[key] ?? 0);
    if (entry.cacheHit) totals.cacheHits += 1;
    const command = String(entry.command ?? 'unknown');
    const commandTotals = byCommand.get(command) ?? { command, count: 0, responseTokens: 0 };
    commandTotals.count += 1;
    commandTotals.responseTokens += Number(entry.responseTokens ?? 0);
    byCommand.set(command, commandTotals);
    for (const path of entry.selectedPaths ?? []) {
      const current = repeatedPaths.get(path) ?? { path, reads: 0 };
      current.reads += 1;
      repeatedPaths.set(path, current);
    }
  }
  const limit = Math.max(1, Number(options.limit ?? 20));
  return {
    schemaVersion: 1,
    source: { artifactPath: context.config.usage.artifactPath },
    privacy: { promptContentIncluded: false, sourceContentIncluded: false },
    totals,
    byCommand: [...byCommand.values()].sort((a, b) => b.responseTokens - a.responseTokens),
    repeatedPaths: [...repeatedPaths.values()]
      .sort((a, b) => b.reads - a.reads || a.path.localeCompare(b.path))
      .slice(0, limit),
  };
};
