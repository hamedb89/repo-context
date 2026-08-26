import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { RepoContextError } from './errors.js';

const execFileAsync = promisify(execFile);
const rounded = (value) => Math.round(value * 100) / 100;
const percentile = (values, fraction) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
};
const normalizeConcept = (value) =>
  value
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, '-');

const marker = (context, kind, value) => `@${context.config.markers.prefix}:${kind} ${value}`;

const normalizeMap = (parsed) => {
  const domains = parsed.domains.map((domain) => {
    const boundaries = domain.boundaries ?? (domain.boundary ? [domain.boundary] : []);
    return {
      ...domain,
      boundary: boundaries[0] ?? null,
      boundaries,
      dependsOn: domain.dependsOn ?? [],
      landmarks: domain.landmarks ?? [],
    };
  });
  const domainByBoundary = new Map(
    domains.flatMap((domain) => domain.boundaries.map((path) => [path, domain.id])),
  );
  const authored = parsed.workspaces ?? [];
  const workspaces =
    authored.length > 0
      ? authored.map((workspace) => ({ ...workspace, dependsOn: workspace.dependsOn ?? [] }))
      : domains.flatMap((domain) =>
          domain.boundaries.map((path, index) => ({
            id: domain.boundaries.length === 1 ? domain.id : `${domain.id}:${index + 1}`,
            path,
            domain: domain.id,
            dependsOn: [],
            legacy: true,
          })),
        );
  return { ...parsed, domains, workspaces, domainByBoundary };
};

export const readRepoMap = async (context) => {
  const path = resolve(context.rootDirectory, context.config.mapPath);
  let parsed;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch (error) {
    throw new RepoContextError(`Unable to read repository map at ${path}.`, {
      code: 'REPO_MAP_INVALID',
      data: { path, cause: error instanceof Error ? error.message : String(error) },
    });
  }
  if (parsed.version !== 1 || !Array.isArray(parsed.domains)) {
    throw new RepoContextError('Unsupported repository map manifest.', {
      code: 'REPO_MAP_INVALID',
    });
  }
  const normalized = normalizeMap(parsed);
  if (normalized.domains.some(({ boundaries }) => boundaries.length === 0)) {
    throw new RepoContextError('Each repository map domain needs boundary or boundaries.', {
      code: 'REPO_MAP_INVALID',
    });
  }
  return normalized;
};

export const workspaceGraph = async (context) => {
  const [map, discovered] = await Promise.all([
    readRepoMap(context),
    discoverWorkspaceBoundaries(context),
  ]);
  const discoveredByPath = new Map(discovered.map((workspace) => [workspace.path, workspace]));
  const byPackageName = new Map(
    discovered
      .filter(({ packageName }) => packageName)
      .map((workspace) => [workspace.packageName, workspace.path]),
  );
  const workspaceByPath = new Map(map.workspaces.map((workspace) => [workspace.path, workspace]));
  const workspaces = map.workspaces.map((workspace) => {
    const live = discoveredByPath.get(workspace.path);
    const manifestDependencies =
      live?.localDependencyNames
        ?.map((name) => byPackageName.get(name))
        .filter(Boolean)
        .map((path) => workspaceByPath.get(path)?.id)
        .filter(Boolean) ?? [];
    const declaredDomainDependencies =
      map.domains.find(({ id }) => id === workspace.domain)?.dependsOn ?? [];
    const domainWorkspaceDependencies = declaredDomainDependencies.flatMap((domainId) =>
      map.workspaces.filter((candidate) => candidate.domain === domainId).map(({ id }) => id),
    );
    const dependencyIds = [
      ...new Set([...workspace.dependsOn, ...domainWorkspaceDependencies, ...manifestDependencies]),
    ];
    return {
      ...workspace,
      packageName: live?.packageName ?? null,
      manifestPath: live ? `${workspace.path}/${live.manifest ?? 'package.json'}` : null,
      discovered: live !== undefined,
      dependencyIds,
      dependencyEvidenceById: Object.fromEntries(
        dependencyIds.map((dependencyId) => [
          dependencyId,
          [
            ...(workspace.dependsOn.includes(dependencyId) ? ['declared-workspace'] : []),
            ...(domainWorkspaceDependencies.includes(dependencyId) ? ['declared-domain'] : []),
            ...(manifestDependencies.includes(dependencyId) ? ['workspace-manifest'] : []),
          ],
        ]),
      ),
      dependencyEvidence: manifestDependencies.length > 0 ? 'workspace-manifest' : 'declared',
    };
  });
  return { map, workspaces, discovered };
};

export const repoMapDomainSuggestions = async (context) => {
  const map = await readRepoMap(context);
  return map.domains.map((domain) => ({
    value: domain.id,
    description: `${domain.description} (${domain.boundary})`,
  }));
};

const inferredPackagePrefixes = (packageNames) => {
  const counts = new Map();
  for (const name of packageNames) {
    const match = /^(@[^/]+\/)/.exec(name);
    if (match) counts.set(match[1], (counts.get(match[1]) ?? 0) + 1);
  }
  return [...counts].filter(([, count]) => count >= 2).map(([prefix]) => prefix);
};

export const discoverWorkspaceBoundaries = async (context) => {
  const candidatesByRoot = await Promise.all(
    context.config.workspace.roots.map(async (root) => {
      const candidates = [];
      let entries = [];
      try {
        entries = await readdir(resolve(context.rootDirectory, root), {
          withFileTypes: true,
        });
      } catch {
        return candidates;
      }
      const manifests = await Promise.all(
        entries
          .filter((entry) => entry.isDirectory())
          .map(async (entry) => {
            const boundaryPath = `${root}/${entry.name}`;
            try {
              const packageJson = JSON.parse(
                await readFile(
                  resolve(context.rootDirectory, boundaryPath, 'package.json'),
                  'utf8',
                ),
              );
              return {
                path: boundaryPath,
                manifest: 'package.json',
                packageName: packageJson.name,
                dependencyNames: Object.keys({
                  ...packageJson.dependencies,
                  ...packageJson.devDependencies,
                  ...packageJson.optionalDependencies,
                  ...packageJson.peerDependencies,
                }),
              };
            } catch {
              // Directories without package manifests are not workspace boundaries.
              return null;
            }
          }),
      );
      return manifests.filter(Boolean);
    }),
  );
  const candidates = candidatesByRoot.flat();

  const packageNames = candidates.map(({ packageName }) => packageName).filter(Boolean);
  const prefixes =
    context.config.workspace.localPackagePrefixes.length > 0
      ? context.config.workspace.localPackagePrefixes
      : inferredPackagePrefixes(packageNames);
  const knownNames = new Set(packageNames);
  const boundaries = candidates.map((candidate) => ({
    path: candidate.path,
    manifest: candidate.manifest,
    packageName: candidate.packageName,
    localDependencyNames: candidate.dependencyNames.filter(
      (name) => knownNames.has(name) || prefixes.some((prefix) => name.startsWith(prefix)),
    ),
  }));

  const nativeBoundaries = await Promise.all(
    context.config.workspace.nativeBoundaries.map(async (native, index) => {
      if (boundaries.some(({ path }) => path === native.path)) return null;
      if (
        context.config.workspace.nativeBoundaries.findIndex(({ path }) => path === native.path) !==
        index
      )
        return null;
      try {
        await readFile(resolve(context.rootDirectory, native.path, native.manifest));
        return { path: native.path, manifest: native.manifest, native: true };
      } catch {
        // Optional native boundary is absent.
        return null;
      }
    }),
  );
  boundaries.push(...nativeBoundaries.filter(Boolean));
  return boundaries.sort((left, right) => left.path.localeCompare(right.path));
};

const inspectLandmark = async (context, domain, landmark) => {
  const missingMarkers = [];
  try {
    const source = await readFile(resolve(context.rootDirectory, landmark.path), 'utf8');
    const required = [marker(context, 'domain', domain.id), marker(context, 'role', landmark.role)];
    const prefix = context.config.markers.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const declaredFlows = [
      ...source.matchAll(new RegExp(`@${prefix}:flow\\s+([^\\r\\n]+)`, 'g')),
    ].flatMap((match) => match[1]?.trim().split(/\s+/) ?? []);
    missingMarkers.push(
      ...required.filter((candidate) => !source.includes(candidate)),
      ...landmark.flows
        .filter((flow) => !declaredFlows.includes(flow))
        .map((flow) => marker(context, 'flow', flow)),
    );
    return {
      ...landmark,
      exists: true,
      valid: missingMarkers.length === 0,
      missingMarkers,
    };
  } catch {
    return {
      ...landmark,
      exists: false,
      valid: false,
      missingMarkers,
    };
  }
};

export const inspectRepoMapDomain = async (context, domainId) => {
  const map = await readRepoMap(context);
  const domain = map.domains.find(({ id }) => id === domainId);
  if (!domain) {
    throw new RepoContextError(`Unknown repository map domain "${domainId}".`, {
      code: 'REPO_MAP_DOMAIN_UNKNOWN',
      data: { availableDomains: map.domains.map(({ id }) => id) },
    });
  }
  const graph = await workspaceGraph(context);
  const domainWorkspaces = graph.workspaces.filter(({ domain: id }) => id === domainId);
  const landmarks = await Promise.all(
    domain.landmarks.map((landmark) => inspectLandmark(context, domain, landmark)),
  );
  const issues = [];
  for (const workspace of domainWorkspaces) {
    if (!workspace.discovered) {
      issues.push({
        code: 'UNKNOWN_BOUNDARY',
        path: workspace.path,
        message: `Workspace "${workspace.id}" maps unknown boundary "${workspace.path}".`,
      });
    }
    for (const dependency of workspace.dependencyIds) {
      if (!graph.workspaces.some(({ id }) => id === dependency)) {
        issues.push({
          code: 'UNKNOWN_WORKSPACE_DEPENDENCY',
          path: workspace.path,
          message: `Workspace "${workspace.id}" depends on unknown workspace "${dependency}".`,
        });
      }
    }
  }
  for (const landmark of landmarks) {
    if (!landmark.exists) {
      issues.push({
        code: 'MISSING_LANDMARK',
        path: landmark.path,
        message: `Landmark "${landmark.path}" does not exist or cannot be read.`,
      });
    } else if (!landmark.valid) {
      issues.push({
        code: 'MISSING_MARKER',
        path: landmark.path,
        message: `Missing ${landmark.missingMarkers.join(', ')}.`,
      });
    }
  }
  const workspaceEvidence = domainWorkspaces.map((workspace) => ({
    id: workspace.id,
    path: workspace.path,
    registered: workspace.discovered,
    source: workspace.dependencyEvidence,
    dependencies: workspace.dependencyIds.map((id) => {
      const dependency = graph.workspaces.find((candidate) => candidate.id === id);
      return { workspace: id, domain: dependency?.domain ?? null, path: dependency?.path ?? null };
    }),
  }));
  const confidence =
    issues.length > 0
      ? 'stale'
      : domainWorkspaces.some(
            ({ dependencyEvidence }) => dependencyEvidence !== 'workspace-manifest',
          )
        ? 'advisory'
        : 'verified';
  return {
    domain: {
      id: domain.id,
      boundary: domain.boundary,
      boundaries: domain.boundaries,
      description: domain.description,
    },
    confidence,
    evidence: { workspaces: workspaceEvidence, landmarks },
    suggestedDependsOn: null,
    issues,
  };

  /* Legacy single-boundary inspection retained below for source-history readability. */
  {
    const workspaceBoundaries = await discoverWorkspaceBoundaries(context);
    const boundary = workspaceBoundaries.find(({ path }) => path === domain.boundary);
    const boundaryByPackageName = new Map(
      workspaceBoundaries
        .filter(({ packageName }) => packageName)
        .map((candidate) => [candidate.packageName, candidate.path]),
    );
    const domainByBoundary = new Map(
      map.domains.map((candidate) => [candidate.boundary, candidate]),
    );
    const landmarks = await Promise.all(
      domain.landmarks.map((landmark) => inspectLandmark(context, domain, landmark)),
    );
    const issues = [];
    if (!boundary) {
      issues.push({
        code: 'UNKNOWN_BOUNDARY',
        path: domain.boundary,
        message: `Domain "${domain.id}" maps unknown workspace boundary "${domain.boundary}".`,
      });
    }
    for (const landmark of landmarks) {
      if (!landmark.exists) {
        issues.push({
          code: 'MISSING_LANDMARK',
          path: landmark.path,
          message: `Landmark "${landmark.path}" does not exist or cannot be read.`,
        });
      } else if (!landmark.valid) {
        issues.push({
          code: 'MISSING_MARKER',
          path: landmark.path,
          message: `Missing ${landmark.missingMarkers.join(', ')}.`,
        });
      }
    }

    const dependencyEvidence = boundary?.localDependencyNames
      ? 'workspace-manifest'
      : 'declared-only';
    const discoveredEvidence =
      boundary?.localDependencyNames?.map((packageName) => {
        const dependencyBoundary = boundaryByPackageName.get(packageName);
        return {
          packageName,
          boundary: dependencyBoundary ?? null,
          domain: dependencyBoundary
            ? (domainByBoundary.get(dependencyBoundary)?.id ?? null)
            : null,
        };
      }) ?? null;
    const unresolved = discoveredEvidence?.filter(({ domain: id }) => id === null) ?? [];
    const discovered = discoveredEvidence
      ? discoveredEvidence
          .map(({ domain: id }) => id)
          .filter(Boolean)
          .sort()
      : null;
    const declared = [...domain.dependsOn].sort();
    const missingFromMap = discovered
      ? discovered.filter((dependency) => !declared.includes(dependency))
      : [];
    const staleInMap = discovered
      ? declared.filter((dependency) => !discovered.includes(dependency))
      : [];

    for (const dependency of missingFromMap) {
      issues.push({
        code: 'MISSING_DEPENDENCY_EDGE',
        path: domain.boundary,
        message: `Domain "${domain.id}" omits workspace dependency "${dependency}".`,
      });
    }
    for (const dependency of staleInMap) {
      issues.push({
        code: 'STALE_DEPENDENCY_EDGE',
        path: domain.boundary,
        message: `Domain "${domain.id}" declares absent workspace dependency "${dependency}".`,
      });
    }
    for (const dependency of unresolved) {
      issues.push({
        code: dependency.boundary ? 'UNMAPPED_DEPENDENCY' : 'UNKNOWN_WORKSPACE_DEPENDENCY',
        path: dependency.boundary ?? domain.boundary,
        message: dependency.boundary
          ? `Workspace dependency "${dependency.packageName}" has no repository map domain.`
          : `Workspace dependency "${dependency.packageName}" does not resolve to a discovered boundary.`,
      });
    }

    const confidence =
      issues.length > 0
        ? 'stale'
        : dependencyEvidence === 'workspace-manifest'
          ? 'verified'
          : 'advisory';
    return {
      domain: {
        id: domain.id,
        boundary: domain.boundary,
        description: domain.description,
      },
      confidence,
      evidence: {
        boundary: {
          registered: boundary !== undefined,
          source: !boundary ? 'missing' : boundary.packageName ? 'package.json' : 'native-boundary',
        },
        dependencies: {
          source: dependencyEvidence,
          declared,
          discovered,
          unresolved,
          missingFromMap,
          staleInMap,
        },
        landmarks,
      },
      suggestedDependsOn:
        unresolved.length === 0 && (missingFromMap.length > 0 || staleInMap.length > 0)
          ? discovered
          : null,
      issues,
    };
  }
};

const search = async (
  context,
  query,
  exactMarker = false,
  roots = context.config.workspace.roots,
) => {
  const startedAt = performance.now();
  try {
    const { stdout } = await execFileAsync(
      'rg',
      [
        '--files-with-matches',
        '--ignore-case',
        ...(exactMarker ? [] : ['--fixed-strings']),
        query,
        '--glob',
        '!**/Generated/**',
        ...(roots.length > 0 ? roots : ['.']),
      ],
      { cwd: context.rootDirectory, maxBuffer: 10 * 1024 * 1024 },
    );
    return {
      durationMs: rounded(performance.now() - startedAt),
      matches: stdout.trim() ? stdout.trim().split('\n').length : 0,
    };
  } catch (error) {
    if (error?.code === 1) {
      return { durationMs: rounded(performance.now() - startedAt), matches: 0 };
    }
    return { durationMs: null, matches: null };
  }
};

const measureMarkerLookups = async (context, domains) => {
  const samples = [];
  for (const domain of domains) {
    const escaped = domain.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const tagged = await search(
      context,
      `^// @${context.config.markers.prefix}:domain ${escaped}$`,
      true,
      domain.boundaries,
    );
    const plain = await search(context, domain.id, false, domain.boundaries);
    samples.push({
      domain: domain.id,
      taggedDurationMs: tagged.durationMs,
      taggedMatches: tagged.matches,
      plainDurationMs: plain.durationMs,
      plainMatches: plain.matches,
      candidateReductionPercent:
        plain.matches === 0 ? 0 : rounded(((plain.matches - tagged.matches) / plain.matches) * 100),
    });
  }
  const taggedDurations = samples
    .map(({ taggedDurationMs }) => taggedDurationMs)
    .filter((value) => value !== null);
  const plainDurations = samples
    .map(({ plainDurationMs }) => plainDurationMs)
    .filter((value) => value !== null);
  const reductions = samples.map(({ candidateReductionPercent }) => candidateReductionPercent);
  return {
    strategy: `rg exact @${context.config.markers.prefix}:domain marker versus fixed-string comparison`,
    samples,
    taggedMedianMs: rounded(percentile(taggedDurations, 0.5)),
    taggedP95Ms: rounded(percentile(taggedDurations, 0.95)),
    plainMedianMs: rounded(percentile(plainDurations, 0.5)),
    plainP95Ms: rounded(percentile(plainDurations, 0.95)),
    medianCandidateReductionPercent: rounded(percentile(reductions, 0.5)),
  };
};

export const inspectRepoMap = async (context) => {
  const startedAt = performance.now();
  const map = await readRepoMap(context);
  const workspaceBoundaries = await discoverWorkspaceBoundaries(context);
  const issues = [];
  const domainIds = new Set();
  const mappedBoundaries = new Map();
  const conceptAliases = new Map();

  for (const domain of map.domains) {
    if (domainIds.has(domain.id)) {
      issues.push({
        code: 'DUPLICATE_DOMAIN',
        message: `Domain "${domain.id}" is declared more than once.`,
      });
    }
    domainIds.add(domain.id);
    for (const boundary of domain.boundaries) {
      if (mappedBoundaries.has(boundary)) {
        issues.push({
          code: 'DUPLICATE_BOUNDARY',
          message: `Boundary "${boundary}" is mapped more than once.`,
        });
      }
      mappedBoundaries.set(boundary, domain.id);
    }
    for (const dependency of domain.dependsOn) {
      if (!map.domains.some(({ id }) => id === dependency)) {
        issues.push({
          code: 'UNKNOWN_DEPENDENCY',
          message: `Domain "${domain.id}" depends on unknown domain "${dependency}".`,
        });
      }
    }
  }
  const workspaceIds = new Set();
  for (const workspace of map.workspaces) {
    if (workspaceIds.has(workspace.id)) {
      issues.push({
        code: 'DUPLICATE_WORKSPACE',
        path: workspace.path,
        message: `Workspace "${workspace.id}" is declared more than once.`,
      });
    }
    workspaceIds.add(workspace.id);
    if (!domainIds.has(workspace.domain)) {
      issues.push({
        code: 'UNKNOWN_WORKSPACE_DOMAIN',
        path: workspace.path,
        message: `Workspace "${workspace.id}" belongs to unknown domain "${workspace.domain}".`,
      });
    } else if (mappedBoundaries.get(workspace.path) !== workspace.domain) {
      issues.push({
        code: 'WORKSPACE_DOMAIN_MISMATCH',
        path: workspace.path,
        message: `Workspace "${workspace.id}" is not represented by its domain boundaries.`,
      });
    }
    for (const dependency of workspace.dependsOn) {
      if (!map.workspaces.some(({ id }) => id === dependency)) {
        issues.push({
          code: 'UNKNOWN_WORKSPACE_DEPENDENCY',
          path: workspace.path,
          message: `Workspace "${workspace.id}" depends on unknown workspace "${dependency}".`,
        });
      }
    }
  }
  for (const concept of map.concepts ?? []) {
    for (const alias of [concept.id, ...(concept.aliases ?? [])]) {
      const normalized = normalizeConcept(alias);
      const existing = conceptAliases.get(normalized);
      if (existing) {
        issues.push({
          code: 'DUPLICATE_CONCEPT_ALIAS',
          message: `Concept alias "${alias}" belongs to both "${existing}" and "${concept.id}".`,
        });
      } else {
        conceptAliases.set(normalized, concept.id);
      }
    }
    for (const domain of concept.domains) {
      if (!domainIds.has(domain)) {
        issues.push({
          code: 'UNKNOWN_CONCEPT_DOMAIN',
          message: `Concept "${concept.id}" references unknown domain "${domain}".`,
        });
      }
    }
    for (const path of [
      ...(concept.entryPoints ?? []),
      ...(concept.contracts ?? []),
      ...(concept.tests ?? []),
    ]) {
      try {
        await readFile(resolve(context.rootDirectory, path));
      } catch {
        issues.push({
          code: 'MISSING_CONCEPT_PATH',
          path,
          message: `Concept "${concept.id}" references missing path "${path}".`,
        });
      }
    }
  }

  const discoveredPaths = new Set(workspaceBoundaries.map(({ path }) => path));
  for (const boundary of workspaceBoundaries) {
    if (!mappedBoundaries.has(boundary.path)) {
      issues.push({
        code: 'UNMAPPED_BOUNDARY',
        path: boundary.path,
        message: `Workspace boundary "${boundary.path}" is not mapped.`,
      });
    }
  }
  for (const [boundary, domain] of mappedBoundaries) {
    if (!discoveredPaths.has(boundary)) {
      issues.push({
        code: 'UNKNOWN_BOUNDARY',
        path: boundary,
        message: `Domain "${domain}" maps unknown workspace boundary "${boundary}".`,
      });
    }
  }

  const domainInspections = await Promise.all(
    map.domains.map(({ id }) => inspectRepoMapDomain(context, id)),
  );
  for (const inspection of domainInspections) {
    issues.push(
      ...inspection.issues.filter(
        (issue) =>
          !issues.some((existing) => existing.code === issue.code && existing.path === issue.path),
      ),
    );
  }
  const lookup = await measureMarkerLookups(context, map.domains);
  const landmarks = map.domains.reduce((total, domain) => total + domain.landmarks.length, 0);
  const validLandmarks = domainInspections.reduce(
    (total, inspection) =>
      total + inspection.evidence.landmarks.filter(({ valid }) => valid).length,
    0,
  );
  const coveredBoundaries = workspaceBoundaries.filter(({ path }) =>
    mappedBoundaries.has(path),
  ).length;
  return {
    ok: issues.length === 0,
    manifest: context.config.mapPath,
    domains: map.domains.length,
    workspaceBoundaries: workspaceBoundaries.length,
    coveredBoundaries,
    boundaryCoveragePercent:
      workspaceBoundaries.length === 0
        ? 100
        : rounded((coveredBoundaries / workspaceBoundaries.length) * 100),
    dependencies: map.workspaces.reduce(
      (total, workspace) => total + workspace.dependsOn.length,
      0,
    ),
    concepts: map.concepts?.length ?? 0,
    landmarks,
    validLandmarks,
    landmarkValidityPercent: landmarks === 0 ? 100 : rounded((validLandmarks / landmarks) * 100),
    lookup,
    checkDurationMs: rounded(performance.now() - startedAt),
    issues,
  };
};
