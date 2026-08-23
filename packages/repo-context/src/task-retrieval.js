import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { RepoContextError } from './errors.js';
import { repositorySourceState } from './repo-discovery.js';
import { readRepoMap } from './repo-map.js';

const execFileAsync = promisify(execFile);

const stopWords = new Set([
  'a',
  'an',
  'and',
  'as',
  'at',
  'be',
  'behind',
  'by',
  'for',
  'from',
  'in',
  'into',
  'of',
  'on',
  'or',
  'preserve',
  'the',
  'to',
  'with',
]);

const splitWords = (value) =>
  value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 3 && !stopWords.has(word));

const stem = (word) => {
  if (word.length > 5 && word.endsWith('ing')) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith('ed')) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('es')) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith('s')) return word.slice(0, -1);
  return word;
};

export const planTaskQuery = (query) => {
  const words = [...new Set(splitWords(query))];
  const terms = [...new Set(words.flatMap((word) => [word, stem(word)]))];
  return { phrase: query.trim(), words, terms };
};

const profileDetails = (context, profileName) => {
  const profile = context.config.search.profiles[profileName];
  if (!profile) {
    throw new RepoContextError(`Unknown search profile "${profileName}".`, {
      code: 'SEARCH_PROFILE_UNKNOWN',
      data: { availableProfiles: Object.keys(context.config.search.profiles) },
    });
  }
  return {
    profile,
    roots: profile.roots ?? context.config.commands.fallbackSearchRoots,
    ignoredPaths: [
      ...new Set([...context.config.source.ignoredPaths, ...(profile.ignoredPaths ?? [])]),
    ],
  };
};

const globArgs = (profile, ignoredPaths) => [
  ...ignoredPaths.flatMap((path) => ['-g', `!${path}`, '-g', `!${path}/**`]),
  ...(profile.include ?? []).flatMap((glob) => ['-g', glob]),
  ...(profile.exclude ?? []).flatMap((glob) => ['-g', `!${glob}`]),
];

const runRg = async (context, args) => {
  try {
    const { stdout } = await execFileAsync('rg', args, {
      cwd: context.rootDirectory,
      maxBuffer: 30 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    if (error?.code === 1) return error.stdout ?? '';
    if (error?.code === 'ENOENT') {
      throw new RepoContextError('Task retrieval requires ripgrep (rg).', {
        code: 'SEARCH_UNAVAILABLE',
      });
    }
    throw new RepoContextError('Task retrieval search failed.', {
      code: 'SEARCH_FAILED',
    });
  }
};

const candidateFor = (candidates, path) => {
  if (!candidates.has(path)) {
    candidates.set(path, {
      path,
      line: 1,
      text: '',
      score: 0,
      matchedTerms: new Set(),
      signals: new Set(),
      mapConcepts: new Set(),
    });
  }
  return candidates.get(path);
};

const parseMatches = (stdout) =>
  stdout
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const match = /^(.*?):(\d+):(.*)$/.exec(line);
      return match ? [{ path: match[1], line: Number(match[2]), text: match[3] }] : [];
    });

const pathPenalty = (path) => {
  if (/(^|\/)(dist|generated|vendor|coverage)(\/|$)/i.test(path)) return 8;
  if (/\.md$/i.test(path)) return 2;
  return 0;
};

const addTextMatches = async (context, details, plan, candidates) => {
  const base = ['-n', '-i', '--no-heading', '--color', 'never', '--max-count', '3'];
  const globs = globArgs(details.profile, details.ignoredPaths);
  const phraseOutput = await runRg(context, [
    ...base,
    '--fixed-strings',
    ...globs,
    '--',
    plan.phrase,
    ...details.roots,
  ]);
  for (const match of parseMatches(phraseOutput)) {
    const candidate = candidateFor(candidates, match.path);
    candidate.score += 18;
    candidate.line = match.line;
    candidate.text = match.text;
    candidate.signals.add('exact-phrase');
  }
  for (const term of plan.terms) {
    const output = await runRg(context, [
      ...base,
      '--fixed-strings',
      ...globs,
      '--',
      term,
      ...details.roots,
    ]);
    for (const match of parseMatches(output)) {
      const candidate = candidateFor(candidates, match.path);
      if (!candidate.matchedTerms.has(term)) candidate.score += 2;
      candidate.matchedTerms.add(term);
      if (candidate.line === 1 || candidate.text === '') {
        candidate.line = match.line;
        candidate.text = match.text;
      }
      candidate.signals.add('source-term');
    }
  }
};

const addPathMatches = async (context, details, plan, candidates) => {
  const output = await runRg(context, [
    '--files',
    ...globArgs(details.profile, details.ignoredPaths),
    ...details.roots,
  ]);
  for (const path of output.split('\n').filter(Boolean)) {
    const pathWords = new Set(splitWords(path));
    const matches = plan.terms.filter(
      (term) => pathWords.has(term) || path.toLowerCase().includes(term),
    );
    if (matches.length === 0) continue;
    const candidate = candidateFor(candidates, path);
    candidate.score += matches.length * 5;
    matches.forEach((term) => candidate.matchedTerms.add(term));
    candidate.signals.add('path-term');
  }
};

const conceptText = (concept) =>
  [concept.id, concept.description, ...(concept.aliases ?? []), ...(concept.flows ?? [])]
    .filter(Boolean)
    .join(' ');

const mapPaths = (concept) => [
  ...(concept.entryPoints ?? []).map((path) => ({ path, boost: 18, signal: 'map-entry-point' })),
  ...(concept.contracts ?? []).map((path) => ({ path, boost: 14, signal: 'map-contract' })),
  ...(concept.tests ?? []).map((path) => ({ path, boost: 12, signal: 'map-test' })),
];

const addMapMatches = async (context, plan, candidates) => {
  let map;
  try {
    map = await readRepoMap(context);
  } catch {
    return { used: false, exactConcepts: [] };
  }
  const normalizedQuery = plan.phrase.toLowerCase();
  const exactConcepts = new Set();
  for (const concept of map.concepts ?? []) {
    const words = new Set(splitWords(conceptText(concept)));
    const overlap = plan.terms.filter((term) => words.has(term));
    const exactAlias = [concept.id, ...(concept.aliases ?? [])]
      .filter(Boolean)
      .some((value) => normalizedQuery.includes(value.toLowerCase()));
    const directConceptId =
      normalizedQuery.includes(concept.id.toLowerCase()) ||
      normalizedQuery.includes(concept.id.replaceAll('-', ' ').toLowerCase());
    if (!exactAlias && overlap.length < 2) continue;
    if (directConceptId) exactConcepts.add(concept.id);
    for (const mapped of mapPaths(concept)) {
      const candidate = candidateFor(candidates, mapped.path);
      candidate.score += mapped.boost + overlap.length * 2;
      overlap.forEach((term) => candidate.matchedTerms.add(term));
      candidate.signals.add(mapped.signal);
      if (directConceptId) candidate.signals.add('map-exact-concept');
      candidate.mapConcepts.add(concept.id);
    }
  }
  return { used: true, exactConcepts: [...exactConcepts] };
};

export const defaultRetrievalPolicy = Object.freeze({
  minimumCoverage: 0.6,
  minimumScore: 8,
  minimumLexicalMatches: 2,
  pathSignalBoost: 0,
  mapSignalBoost: 0,
  requirePathSignal: true,
  allowExactPhrase: true,
  allowDirectConcept: true,
  maximumFiles: 8,
});

export const rankTaskCandidates = (candidates, override = {}) => {
  const policy = { ...defaultRetrievalPolicy, ...override };
  return candidates
    .map((candidate) => {
      const baseScore = candidate.baseScore ?? candidate.score;
      const mapSignal = candidate.signals.some((signal) => signal.startsWith('map-'));
      return {
        ...candidate,
        baseScore,
        score:
          baseScore +
          (candidate.signals.includes('path-term') ? policy.pathSignalBoost : 0) +
          (mapSignal ? policy.mapSignalBoost : 0),
      };
    })
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.matchedTerms.length - left.matchedTerms.length ||
        left.path.localeCompare(right.path),
    );
};

export const selectGatedCandidates = (ranked, plan, exactConcepts, override = {}) => {
  const policy = { ...defaultRetrievalPolicy, ...override };
  if (exactConcepts.length > 1) return [];
  const minimumLexicalMatches = Math.max(
    policy.minimumLexicalMatches,
    Math.ceil(plan.words.length * policy.minimumCoverage),
  );
  return rankTaskCandidates(ranked, policy)
    .filter((candidate) => {
      if (policy.allowExactPhrase && candidate.signals.includes('exact-phrase')) return true;
      if (
        policy.allowDirectConcept &&
        exactConcepts.length === 1 &&
        candidate.signals.includes('map-exact-concept') &&
        candidate.signals.includes('map-entry-point')
      )
        return true;
      const originalWordMatches = candidate.matchedTerms.filter((term) =>
        plan.words.includes(term),
      ).length;
      return (
        originalWordMatches >= minimumLexicalMatches &&
        (!policy.requirePathSignal || candidate.signals.includes('path-term')) &&
        candidate.score >= policy.minimumScore
      );
    })
    .slice(0, policy.maximumFiles);
};

export const retrieveTaskCandidates = async (context, query, options = {}) => {
  const profileName = options.profile ?? 'default';
  const details = profileDetails(context, profileName);
  const plan = planTaskQuery(query);
  const candidates = new Map();
  await Promise.all([
    addTextMatches(context, details, plan, candidates),
    addPathMatches(context, details, plan, candidates),
  ]);
  const mapResult = options.mapAssisted
    ? await addMapMatches(context, plan, candidates)
    : { used: false, exactConcepts: [] };
  const discovered = [...candidates.values()]
    .map((candidate) => ({
      ...candidate,
      baseScore: candidate.score - pathPenalty(candidate.path),
      score: candidate.score - pathPenalty(candidate.path),
      matchedTerms: [...candidate.matchedTerms],
      signals: [...candidate.signals],
      mapConcepts: [...candidate.mapConcepts],
    }))
    .filter(({ score }) => score > 0);
  const ranked = rankTaskCandidates(discovered, options.policy).slice(
    0,
    options.limit ?? details.profile.limit ?? 40,
  );
  const selected = options.gated
    ? selectGatedCandidates(ranked, plan, mapResult.exactConcepts, options.policy)
    : ranked;
  const strongest = selected[0];
  const confidence = !strongest
    ? 'unknown'
    : strongest.signals.includes('exact-phrase') || strongest.score >= 12
      ? 'verified'
      : strongest.matchedTerms.length >= 2
        ? 'advisory'
        : 'unknown';
  return {
    schemaVersion: 1,
    command: 'task retrieval',
    subject: query,
    source: await repositorySourceState(context),
    confidence,
    strategy: options.gated ? 'gated-mapped' : mapResult.used ? 'mapped' : 'ranked',
    plan,
    mapEvidence: {
      used: mapResult.used,
      exactConcepts: mapResult.exactConcepts,
    },
    gate: options.gated
      ? {
          applied: true,
          exactConcepts: mapResult.exactConcepts,
          policy: { ...defaultRetrievalPolicy, ...options.policy },
          abstained: selected.length === 0,
        }
      : undefined,
    discoveryCandidates: ranked,
    candidates: selected,
    truncated: candidates.size > ranked.length,
  };
};
