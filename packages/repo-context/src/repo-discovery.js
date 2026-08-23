// @repo:domain core
// @repo:role discovery-engine
// @repo:flow repository-discovery

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { RepoContextError } from './errors.js';
import {
  discoverWorkspaceBoundaries,
  inspectRepoMapDomain,
  readRepoMap,
  workspaceGraph,
} from './repo-map.js';
import { harvestContextTraces } from './context-trace.js';

const execFileAsync = promisify(execFile);
const normalizeConcept = (value) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-');
const shellQuote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;

const pathExists = async (path) => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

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

const gitPathspec = (context) =>
  context.config.source.ignoredPaths.flatMap((path) => [`:(exclude)${path}`]);

export const repositorySourceState = async (context) => {
  const excluded = gitPathspec(context);
  const [commit, rawDiff, trackedOutput, untrackedOutput] = await Promise.all([
    gitOutput(context, ['rev-parse', 'HEAD']),
    gitOutput(context, ['diff', '--raw', 'HEAD', '--', '.', ...excluded]),
    gitOutput(context, ['diff', '--name-only', 'HEAD', '--', '.', ...excluded]),
    gitOutput(context, ['ls-files', '--others', '--exclude-standard']),
  ]);
  const ignored = new Set(context.config.source.ignoredPaths);
  const tracked = trackedOutput.split('\n').filter(Boolean);
  const untracked = untrackedOutput.split('\n').filter((path) => path && !ignored.has(path));
  const contentPaths = [...new Set([...tracked, ...untracked])].sort();
  const fingerprint = createHash('sha256').update(rawDiff);
  for (const contentPath of contentPaths) {
    fingerprint.update(contentPath);
    try {
      fingerprint.update(await readFile(resolve(context.rootDirectory, contentPath)));
    } catch {
      fingerprint.update('[missing]');
    }
  }
  return {
    commit: commit || null,
    dirty: rawDiff.length > 0 || untracked.length > 0,
    dirtyFingerprint: fingerprint.digest('hex').slice(0, 16),
  };
};

const resultEnvelope = async (context, command, subject, payload) => ({
  schemaVersion: 1,
  command,
  subject,
  source: await repositorySourceState(context),
  ...payload,
});

export const orientRepository = async (context) => {
  const [map, boundaries, source, health] = await Promise.all([
    readRepoMap(context),
    discoverWorkspaceBoundaries(context),
    repositorySourceState(context),
    import('./repo-map.js').then(({ inspectRepoMap }) => inspectRepoMap(context)),
  ]);
  const invocation = context.config.commands.invocation;
  return {
    schemaVersion: 1,
    command: 'orient',
    subject: 'repository',
    source,
    confidence: !health.ok ? 'stale' : boundaries.length > 0 ? 'verified' : 'advisory',
    summary: `${map.domains.length} mapped domain(s), ${boundaries.length} workspace boundary/boundaries.`,
    workspace: {
      roots: context.config.workspace.roots,
      boundaries,
    },
    map: {
      path: context.config.mapPath,
      domains: map.domains.map(({ id, boundaries: domainBoundaries, description }) => ({
        id,
        boundaries: domainBoundaries,
        description,
      })),
      concepts: (map.concepts ?? []).map(({ id, description }) => ({ id, description })),
    },
    capabilities: [
      'where',
      'search',
      'inspect file',
      'context',
      'impact',
      'test affected',
      'map inspect',
      'map check',
    ],
    nextActions: [
      { command: `${invocation} search <query> --json`, reason: 'Find bounded source evidence.' },
      {
        command: `${invocation} where <concept> --json`,
        reason: 'Resolve a curated product concept.',
      },
      {
        command: `${invocation} impact --changed --json`,
        reason: 'Select affected domains and verification.',
      },
    ],
    evidence: [{ kind: 'repository-map', path: context.config.mapPath, exists: true }],
    health: { config: 'verified', map: health.ok ? 'verified' : 'stale', issues: health.issues },
    truncated: false,
  };
};

export const agentInstructions = async (context) => {
  return orientRepository(context);
};

const ensureWithinRepository = (context, candidate) => {
  const normalized = isAbsolute(candidate)
    ? relative(context.rootDirectory, candidate)
    : candidate.replace(/^\.\//, '');
  if (
    !normalized ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    isAbsolute(normalized)
  ) {
    throw new RepoContextError('File must be inside the repository root.', {
      code: 'FILE_OUTSIDE_REPOSITORY',
    });
  }
  return normalized;
};

export const inspectRepositoryFile = async (context, candidate) => {
  const path = ensureWithinRepository(context, candidate);
  let source;
  try {
    source = await readFile(resolve(context.rootDirectory, path), 'utf8');
  } catch (error) {
    throw new RepoContextError(`Unable to read repository file "${path}".`, {
      code: 'FILE_NOT_FOUND',
      data: { path, cause: error instanceof Error ? error.message : String(error) },
    });
  }
  const map = await readRepoMap(context);
  const workspace = [...map.workspaces]
    .sort((left, right) => right.path.length - left.path.length)
    .find(({ path: boundary }) => path === boundary || path.startsWith(`${boundary}/`));
  const domain = domainForFile(map.domains, path);
  const landmarks = map.domains.flatMap((entry) =>
    entry.landmarks
      .filter((landmark) => landmark.path === path)
      .map((landmark) => ({ domain: entry.id, role: landmark.role, flows: landmark.flows })),
  );
  const markers = [
    ...source.matchAll(
      new RegExp(
        `@${context.config.markers.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:(domain|role|flow)\\s+([^\\r\\n]+)`,
        'g',
      ),
    ),
  ].map((match) => ({ kind: match[1], value: match[2].trim() }));
  return resultEnvelope(context, 'inspect file', path, {
    confidence: domain ? 'verified' : 'advisory',
    summary: domain
      ? `File belongs to the ${domain.id} domain.`
      : 'File has no mapped domain boundary.',
    file: { path, bytes: Buffer.byteLength(source, 'utf8'), lines: source.split(/\r?\n/).length },
    workspace: workspace ? { id: workspace.id, path: workspace.path } : null,
    domain: domain ? { id: domain.id, boundary: domain.boundary } : null,
    landmarks,
    markers,
    evidence: [{ kind: 'file', path, exists: true }],
    nextActions: domain
      ? [
          {
            command: renderCommand(context, context.config.commands.mapInspect, {
              domain: domain.id,
            }),
            reason: 'Inspect mapped dependencies and landmarks.',
          },
        ]
      : [
          {
            command: `${context.config.commands.invocation} search ${shellQuote(path)} --json`,
            reason: 'Find related bounded evidence.',
          },
        ],
    truncated: false,
  });
};

export const searchRepository = async (context, query, options = {}) => {
  const profileName = options.profile ?? 'default';
  const profile = context.config.search.profiles[profileName];
  if (!profile) {
    throw new RepoContextError(`Unknown search profile "${profileName}".`, {
      code: 'SEARCH_PROFILE_UNKNOWN',
      data: { availableProfiles: Object.keys(context.config.search.profiles) },
    });
  }
  const limit = options.limit ?? profile.limit;
  const map = options.domain ? await readRepoMap(context) : null;
  const domain = options.domain ? map.domains.find(({ id }) => id === options.domain) : null;
  if (options.domain && !domain) {
    throw new RepoContextError(`Unknown repository map domain "${options.domain}".`, {
      code: 'REPO_MAP_DOMAIN_UNKNOWN',
      data: { availableDomains: map.domains.map(({ id }) => id) },
    });
  }
  const roots = domain
    ? (profile.roots ?? []).flatMap((root) =>
        domain.boundaries
          .map((boundary) =>
            boundary.startsWith(root) || root.startsWith(boundary) ? boundary : null,
          )
          .filter(Boolean),
      )
    : (profile.roots ?? context.config.commands.fallbackSearchRoots);
  const ignoredPaths = [
    ...new Set([...context.config.source.ignoredPaths, ...(profile.ignoredPaths ?? [])]),
  ];
  const args = [
    '-n',
    '-i',
    '--no-heading',
    '--color',
    'never',
    '--max-count',
    String(limit),
    ...(options.regex ? [] : ['--fixed-strings']),
    ...ignoredPaths.flatMap((path) => ['-g', `!${path}`, '-g', `!${path}/**`]),
    ...(profile.include ?? []).flatMap((glob) => ['-g', glob]),
    ...(profile.exclude ?? []).flatMap((glob) => ['-g', `!${glob}`]),
    '--',
    query,
    ...roots,
  ];
  let stdout = '';
  try {
    ({ stdout } = await execFileAsync('rg', args, {
      cwd: context.rootDirectory,
      maxBuffer: 20 * 1024 * 1024,
    }));
  } catch (error) {
    if (error?.code === 1) stdout = error.stdout ?? '';
    else if (error?.code === 2 && options.regex) {
      throw new RepoContextError('Search regular expression is invalid.', {
        code: 'SEARCH_QUERY_INVALID',
        data: { query },
      });
    } else if (error?.code === 'ENOENT') {
      throw new RepoContextError('Bounded search requires ripgrep (rg).', {
        code: 'SEARCH_UNAVAILABLE',
      });
    } else {
      throw new RepoContextError('Bounded search could not run.', {
        code: 'SEARCH_FAILED',
        data: { message: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  const allMatches = stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const match = /^(.*?):(\d+):(.*)$/.exec(line);
      return match
        ? { path: match[1], line: Number(match[2]), text: match[3] }
        : { path: line, line: null, text: '' };
    });
  const matches = allMatches.slice(0, limit);
  return resultEnvelope(context, 'search', query, {
    confidence: 'verified',
    summary: `${matches.length} bounded match(es) in profile "${profileName}".`,
    query: {
      value: query,
      profile: profileName,
      domain: options.domain ?? null,
      roots,
      ignoredPaths,
      limit,
      regex: Boolean(options.regex),
    },
    matches: options.files
      ? [...new Set(matches.map(({ path }) => path))].map((path) => ({ path }))
      : matches,
    ...(options.rgCommand ? { rgCommand: ['rg', ...args] } : {}),
    evidence: matches.map(({ path, line }) => ({ kind: 'search-match', path, line })),
    nextActions: [...new Set(matches.map(({ path }) => path))].slice(0, 5).map((path) => ({
      command: `${context.config.commands.invocation} inspect file ${shellQuote(path)} --json`,
      reason: 'Inspect a matching file in repository context.',
    })),
    truncated: allMatches.length > matches.length,
  });
};

const renderTemplate = (template, values) =>
  Object.entries(values).reduce(
    (result, [key, value]) => result.replaceAll(`{${key}}`, value),
    template,
  );

const renderCommand = (context, template, values = {}) =>
  renderTemplate(template, {
    invocation: context.config.commands.invocation,
    runner: context.config.commands.runner,
    ...values,
  });

export const repoConceptSuggestions = async (context) => {
  const manifest = await readRepoMap(context);
  return (manifest.concepts ?? []).map(({ id, description }) => ({
    value: id,
    description,
  }));
};

export const whereRepositoryConcept = async (context, value) => {
  const manifest = await readRepoMap(context);
  const normalized = normalizeConcept(value);
  const traced = (await harvestContextTraces(context)).files.flatMap(({ path, trace }) =>
    Object.entries(trace.concepts ?? {}).map(([id, target]) => ({
      id,
      aliases: [],
      description: trace.responsibility ?? id,
      domains: trace.domain ? [trace.domain] : [],
      entryPoints: [
        path.endsWith(`/${context.config.context.traceName}`)
          ? `${path.slice(0, -context.config.context.traceName.length - 1)}/${target}`
          : target,
      ],
      tracePath: path,
    })),
  );
  const concept =
    (manifest.concepts ?? []).find((candidate) =>
      [candidate.id, ...(candidate.aliases ?? [])].some(
        (alias) => normalizeConcept(alias) === normalized,
      ),
    ) ?? traced.find((candidate) => normalizeConcept(candidate.id) === normalized);
  if (!concept) {
    const suggestions = [...(manifest.concepts ?? []), ...traced]
      .filter((candidate) =>
        [candidate.id, ...(candidate.aliases ?? [])].some((alias) => {
          const normalizedAlias = normalizeConcept(alias);
          return normalizedAlias.includes(normalized) || normalized.includes(normalizedAlias);
        }),
      )
      .map(({ id, description }) => ({ id, description }));
    const roots = context.config.commands.fallbackSearchRoots.join(' ');
    return resultEnvelope(context, 'where', value, {
      confidence: 'unknown',
      summary: `No curated repository concept matches "${value}".`,
      relevantPaths: [],
      evidence: [],
      suggestions,
      nextActions: [
        {
          command: `${context.config.commands.invocation} search ${shellQuote(value)} --json`,
          reason: 'Fall back to a bounded repository search.',
        },
      ],
      truncated: false,
    });
  }

  const relevantPaths = [
    ...new Set([
      ...(concept.entryPoints ?? []),
      ...(concept.contracts ?? []),
      ...(concept.tests ?? []),
    ]),
  ];
  const evidence = await Promise.all(
    relevantPaths.map(async (candidate) => ({
      kind: (concept.tests ?? []).includes(candidate)
        ? 'test'
        : (concept.contracts ?? []).includes(candidate)
          ? 'contract'
          : 'entry-point',
      path: candidate,
      exists: await pathExists(resolve(context.rootDirectory, candidate)),
    })),
  );
  const missingPaths = evidence.filter(({ exists }) => !exists);
  return resultEnvelope(context, 'where', concept.id, {
    confidence: missingPaths.length > 0 ? 'stale' : 'verified',
    summary: concept.description,
    concept,
    relevantPaths,
    evidence,
    nextActions: concept.domains.map((domain) => ({
      command: renderCommand(context, context.config.commands.mapInspect, { domain }),
      reason: `Verify the ${domain} domain before implementation.`,
    })),
    truncated: false,
  });
};

const changedFiles = async (context) => {
  const excluded = gitPathspec(context);
  const [tracked, untracked] = await Promise.all([
    gitOutput(context, ['diff', '--name-only', 'HEAD', '--', '.', ...excluded]),
    gitOutput(context, ['ls-files', '--others', '--exclude-standard']),
  ]);
  const ignored = new Set(context.config.source.ignoredPaths);
  return [
    ...new Set([
      ...tracked.split('\n').filter(Boolean),
      ...untracked.split('\n').filter((path) => path && !ignored.has(path)),
    ]),
  ].sort();
};

const normalizeFiles = (context, files) =>
  files.map((file) =>
    isAbsolute(file) ? relative(context.rootDirectory, file) : file.replace(/^\.\//, ''),
  );

const domainForFile = (domains, file) =>
  [...domains]
    .flatMap((domain) => domain.boundaries.map((boundary) => ({ ...domain, boundary })))
    .sort((left, right) => right.boundary.length - left.boundary.length)
    .find((domain) => file === domain.boundary || file.startsWith(`${domain.boundary}/`));

const discoveryConfidence = async (context, affected, unknownFiles) => {
  const inspected = await Promise.all(affected.map(({ id }) => inspectRepoMapDomain(context, id)));
  if (inspected.some(({ confidence }) => confidence === 'stale')) return 'stale';
  if (unknownFiles.length > 0 || inspected.some(({ confidence }) => confidence === 'advisory')) {
    return 'advisory';
  }
  return 'verified';
};

const matchesRule = (rule, directDomainIds, normalizedFiles) => {
  const domainMatch = (rule.domains ?? []).some((id) => directDomainIds.has(id));
  const fileMatch = (rule.files ?? []).some((path) => normalizedFiles.includes(path));
  const prefixMatch = (rule.filePrefixes ?? []).some((prefix) =>
    normalizedFiles.some((file) => file.startsWith(prefix)),
  );
  return domainMatch || fileMatch || prefixMatch;
};

export const impactRepository = async (context, options = {}) => {
  const { map: manifest, workspaces } = await workspaceGraph(context);
  const changed = options.changed ?? false;
  const inputFiles = changed ? await changedFiles(context) : (options.files ?? []);
  const normalizedFiles = normalizeFiles(context, inputFiles);
  const directWorkspaceIds = new Set();
  const unknownFiles = [];
  if (options.domainId) {
    if (!manifest.domains.some(({ id }) => id === options.domainId)) {
      throw new RepoContextError(`Unknown repository map domain "${options.domainId}".`, {
        code: 'REPO_MAP_DOMAIN_UNKNOWN',
        data: { availableDomains: manifest.domains.map(({ id }) => id) },
      });
    }
    for (const workspace of workspaces.filter(({ domain }) => domain === options.domainId)) {
      directWorkspaceIds.add(workspace.id);
    }
  }
  for (const file of normalizedFiles) {
    const workspace = [...workspaces]
      .sort((left, right) => right.path.length - left.path.length)
      .find(({ path }) => file === path || file.startsWith(`${path}/`));
    if (workspace) directWorkspaceIds.add(workspace.id);
    else unknownFiles.push(file);
  }

  const dependentsByWorkspace = new Map(workspaces.map(({ id }) => [id, []]));
  for (const workspace of workspaces) {
    for (const dependency of workspace.dependencyIds) {
      dependentsByWorkspace.get(dependency)?.push(workspace.id);
    }
  }
  const reasons = new Map(
    [...directWorkspaceIds].map((id) => [id, { kind: 'changed-file', via: null }]),
  );
  const queue = [...directWorkspaceIds];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current) continue;
    for (const dependent of dependentsByWorkspace.get(current) ?? []) {
      if (reasons.has(dependent)) continue;
      reasons.set(dependent, { kind: 'dependent', via: current });
      queue.push(dependent);
    }
  }
  const affected = [...reasons].flatMap(([workspaceId, reason]) => {
    const workspace = workspaces.find(({ id }) => id === workspaceId);
    return workspace
      ? [
          {
            id: workspace.domain,
            workspace: workspace.id,
            domain: workspace.domain,
            path: workspace.path,
            reason,
          },
        ]
      : [];
  });
  const direct = affected.filter(({ reason }) => reason.kind === 'changed-file');
  const testWorkspaces = affected.filter(
    ({ reason }) =>
      reason.kind === 'changed-file' || (reason.via !== null && directWorkspaceIds.has(reason.via)),
  );
  const fallbackDomainIds = new Set();
  const workspaceTestCommands = testWorkspaces.flatMap((workspace) => {
    const commands = context.config.commands.testsByWorkspace[workspace.workspace] ?? [];
    if (commands.length === 0) fallbackDomainIds.add(workspace.domain);
    return commands.map((command) =>
      renderCommand(context, command, {
        workspace: workspace.workspace,
        domain: workspace.domain,
        path: workspace.path,
      }),
    );
  });
  const testDomainIds = new Set(testWorkspaces.map(({ domain }) => domain));
  const testCommands = [
    ...new Set([
      ...workspaceTestCommands,
      ...[...fallbackDomainIds].flatMap((id) =>
        (context.config.commands.testsByDomain[id] ?? []).map((command) =>
          renderCommand(context, command, { domain: id }),
        ),
      ),
    ]),
  ];
  if (
    testCommands.length === 0 &&
    context.config.commands.fallbackTest &&
    (normalizedFiles.length > 0 || directWorkspaceIds.size > 0)
  ) {
    testCommands.push(renderCommand(context, context.config.commands.fallbackTest));
  }
  const generatedArtifacts = [
    ...new Set(
      context.config.commands.verificationRules
        .filter((rule) => matchesRule(rule, testDomainIds, normalizedFiles))
        .flatMap((rule) => rule.commands.map((command) => renderCommand(context, command))),
    ),
  ];
  const allCommands = [...new Set([...testCommands, ...generatedArtifacts])];
  const confidence = await discoveryConfidence(
    context,
    [...new Map(affected.map(({ domain }) => [domain, { id: domain }])).values()],
    unknownFiles,
  );
  const limit = options.limit ?? 80;
  const boundedAffected = affected.slice(0, limit);
  const command = options.command ?? 'impact';
  const summary =
    command === 'test affected'
      ? `${testCommands.length} affected-test command(s) selected with ${confidence} confidence.`
      : `${direct.length} direct workspace(s), ${affected.length - direct.length} dependent workspace(s), ${allCommands.length} verification command(s).`;
  return resultEnvelope(
    context,
    command,
    options.domainId ?? (changed ? 'current-diff' : normalizedFiles.join(',')),
    {
      confidence,
      summary,
      inputs: {
        changed,
        domain: options.domainId ?? null,
        files: normalizedFiles,
      },
      direct,
      affected: boundedAffected,
      unknownFiles,
      generatedArtifacts,
      tests: {
        commands: testCommands,
        rationale: 'Tests cover directly changed domains and their immediate dependents.',
      },
      evidence: boundedAffected.map(({ workspace, domain, path, reason }) => ({
        kind: reason.kind,
        workspace,
        domain,
        path,
        via: reason.via,
      })),
      nextActions: allCommands.map((nextCommand) => ({
        command: nextCommand,
        reason: testCommands.includes(nextCommand)
          ? 'Exercise affected behavior.'
          : 'Verify an affected generated artifact or repository contract.',
      })),
      truncated: affected.length > boundedAffected.length,
    },
  );
};

export const compactDiscoveryResult = (result) => {
  const compact = {
    schemaVersion: result.schemaVersion,
    command: result.command,
    subject: result.subject,
    confidence: result.confidence,
    summary: result.summary,
    source: result.source,
  };
  if (result.relevantPaths) compact.relevantPaths = result.relevantPaths;
  if (result.direct) {
    compact.direct = result.direct.map(({ id, path }) => ({ id, path }));
  }
  if (result.affected) {
    compact.affected = result.affected.map(({ id, reason }) => ({
      id,
      via: reason.via,
    }));
  }
  if (result.unknownFiles?.length) compact.unknownFiles = result.unknownFiles;
  if (result.generatedArtifacts?.length) {
    compact.generatedArtifacts = result.generatedArtifacts;
  }
  compact.nextActions = result.nextActions.map(({ command }) => command);
  compact.truncated = result.truncated;
  return compact;
};

export const formatDiscoveryResult = (result) =>
  [
    `${result.confidence.toUpperCase()}: ${result.summary}`,
    ...(result.relevantPaths ?? []).map((path) => `  ${path}`),
    ...(result.affected ?? []).map(({ id, reason }) => {
      const via = reason.via ? ` via ${reason.via}` : '';
      return `  ${id} (${reason.kind}${via})`;
    }),
    ...result.nextActions.map(({ command }) => `  → ${command}`),
    ...(result.truncated ? ['  … output truncated; narrow the query'] : []),
  ].join('\n');
