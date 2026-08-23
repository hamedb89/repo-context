import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, open, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';

import { RepoContextError } from './errors.js';
import { countReferenceTokens } from './output.js';
import { workspaceGraph } from './repo-map.js';

const semanticSchemaVersion = 1;
const semanticEngineVersion = 1;
const rendererVersion = 1;

const hash = (value, length = 64) =>
  createHash('sha256')
    .update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value))
    .digest('hex')
    .slice(0, length);

const wordsFor = (value) => [
  ...new Set(
    String(value ?? '')
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((word) => word.length >= 3),
  ),
];

const escapeMermaid = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\n', '&#10;');

const stableUnique = (values) => [...new Set(values)].sort();
const uniqueInOrder = (values) => [...new Set(values)];
const readOptional = async (path) => {
  try {
    return { exists: true, content: await readFile(path) };
  } catch {
    return { exists: false, content: Buffer.from('') };
  }
};

const cachePath = async (context) => {
  const root = resolve(context.rootDirectory, '.repo-context');
  try {
    if ((await lstat(root)).isSymbolicLink()) {
      throw new RepoContextError('Semantic cache directory cannot be a symbolic link.', {
        code: 'SEMANTIC_CACHE_PATH_UNSAFE',
      });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const configured = context.config.semantic.artifactPath;
  const candidate = configured
    ? resolve(isAbsolute(configured) ? configured : resolve(context.rootDirectory, configured))
    : resolve(root, 'semantic-context.json');
  if (dirname(candidate) !== root) {
    throw new RepoContextError(
      'Semantic cache artifactPath must be a direct child of .repo-context.',
      { code: 'SEMANTIC_CACHE_PATH_UNSAFE' },
    );
  }
  return candidate;
};

const relativePath = (context, path) => relative(context.rootDirectory, path).replaceAll('\\', '/');

const evidenceInventory = async (context) => {
  const paths = new Set([resolve(context.rootDirectory, context.config.mapPath)]);
  for (const root of context.config.workspace.roots) {
    try {
      const entries = await readdir(resolve(context.rootDirectory, root), { withFileTypes: true });
      for (const entry of entries) {
        if (entry.isDirectory())
          paths.add(resolve(context.rootDirectory, root, entry.name, 'package.json'));
      }
    } catch {
      // An absent workspace root is still represented by its configured value below.
    }
  }
  for (const native of context.config.workspace.nativeBoundaries) {
    paths.add(resolve(context.rootDirectory, native.path, native.manifest));
  }
  const entries = await Promise.all(
    [...paths].sort().map(async (path) => {
      const optional = await readOptional(path);
      return { path: relativePath(context, path), ...optional };
    }),
  );
  return {
    paths: entries.map(({ path }) => path),
    fingerprint: hash(
      {
        engine: semanticEngineVersion,
        mapPath: context.config.mapPath,
        workspace: context.config.workspace,
        entries: entries.map(({ path, exists, content }) => ({
          path,
          exists,
          hash: hash(content),
        })),
      },
      24,
    ),
  };
};

const entity = (type, id, attributes, evidence) => ({
  key: `${type}:${id}`,
  type,
  id,
  attributes,
  evidence,
});

const relation = (type, from, to, evidence) => ({
  id: `${type}:${from}->${to}`,
  type,
  from,
  to,
  evidence,
});

const buildFactGraph = async (context, evidence) => {
  const graphInput = await workspaceGraph(context);
  const entities = [];
  const relations = [];
  const workspaceById = new Map();
  for (const domain of graphInput.map.domains) {
    entities.push(
      entity(
        'domain',
        domain.id,
        {
          description: domain.description,
          boundaries: domain.boundaries,
        },
        [{ kind: 'repository-map', path: context.config.mapPath }],
      ),
    );
  }
  for (const workspace of graphInput.workspaces) {
    const current = entity(
      'workspace',
      workspace.id,
      {
        path: workspace.path,
        domain: workspace.domain,
        packageName: workspace.packageName,
      },
      [
        {
          kind: workspace.discovered ? 'workspace-manifest' : 'repository-map',
          path: workspace.manifestPath ?? context.config.mapPath,
        },
      ],
    );
    workspaceById.set(workspace.id, current);
    entities.push(current);
    relations.push(
      relation('belongs_to', current.key, `domain:${workspace.domain}`, current.evidence),
    );
  }
  for (const workspace of graphInput.workspaces) {
    for (const dependencyId of workspace.dependencyIds) {
      if (!workspaceById.has(dependencyId)) continue;
      const sources = workspace.dependencyEvidenceById?.[dependencyId] ?? [
        workspace.dependencyEvidence,
      ];
      relations.push(
        relation(
          'depends_on',
          `workspace:${workspace.id}`,
          `workspace:${dependencyId}`,
          sources.map((kind) => ({
            kind,
            path: kind === 'workspace-manifest' ? workspace.manifestPath : context.config.mapPath,
          })),
        ),
      );
    }
  }
  for (const concept of graphInput.map.concepts ?? []) {
    const current = entity(
      'concept',
      concept.id,
      {
        description: concept.description ?? '',
        aliases: concept.aliases ?? [],
      },
      [{ kind: 'repository-map', path: context.config.mapPath }],
    );
    entities.push(current);
    for (const domainId of concept.domains ?? []) {
      relations.push(relation('describes', current.key, `domain:${domainId}`, current.evidence));
    }
    for (const [kind, paths] of Object.entries({
      entry_point: concept.entryPoints ?? [],
      contract: concept.contracts ?? [],
      test: concept.tests ?? [],
    })) {
      for (const path of paths) {
        const artifact = entity('artifact', path, { path, kind }, [
          {
            kind: 'repository-map',
            path: context.config.mapPath,
          },
        ]);
        if (!entities.some(({ key }) => key === artifact.key)) entities.push(artifact);
        relations.push(relation('points_to', current.key, artifact.key, current.evidence));
      }
    }
  }
  const canonical = {
    schemaVersion: semanticSchemaVersion,
    engineVersion: semanticEngineVersion,
    entities: entities.sort((left, right) => left.key.localeCompare(right.key)),
    relations: relations.sort((left, right) => left.id.localeCompare(right.id)),
  };
  return {
    ...canonical,
    fingerprint: hash(canonical, 24),
    evidence,
  };
};

const querySignature = (query) => hash(wordsFor(query).join('|'), 24);

const scoreEntity = (candidate, query, queryWords) => {
  const attributes = candidate.attributes ?? {};
  const aliases = attributes.aliases ?? [];
  const identityValues = [candidate.id, ...aliases].filter(Boolean).map(String);
  const values = [...identityValues, attributes.description, attributes.path]
    .filter(Boolean)
    .map(String);
  const queryPhrase = queryWords.join(' ');
  const exact = identityValues.some((value) => {
    const candidatePhrase = wordsFor(value).join(' ');
    return candidatePhrase && ` ${queryPhrase} `.includes(` ${candidatePhrase} `);
  });
  const candidateWords = new Set(wordsFor(values.join(' ')));
  const overlap = queryWords.filter((word) => candidateWords.has(word)).length;
  if (!exact && overlap < 2) return 0;
  return (exact ? 20 : 0) + overlap * 3;
};

const selectView = (factGraph, query, cachedMemory, options) => {
  const queryWords = wordsFor(query);
  const signature = querySignature(query);
  const byKey = new Map(factGraph.entities.map((entry) => [entry.key, entry]));
  const scores = factGraph.entities
    .map((candidate) => ({
      key: candidate.key,
      score: scoreEntity(candidate, query, queryWords),
    }))
    .filter(({ score }) => score > 0);
  const maximumEntities = options.maximumEntities ?? 14;
  const seedLimit = Math.min(options.maximumSeeds ?? 3, maximumEntities);
  const validated = cachedMemory.validated?.[signature]?.entityKeys ?? [];
  const seeds = uniqueInOrder([
    ...validated.filter((key) => byKey.has(key)),
    ...scores
      .sort((left, right) => right.score - left.score || left.key.localeCompare(right.key))
      .map(({ key }) => key),
  ]).slice(0, seedLimit);
  if (seeds.length === 0) return null;
  const adjacency = new Map(factGraph.entities.map(({ key }) => [key, []]));
  for (const edge of factGraph.relations) {
    if (adjacency.has(edge.from)) adjacency.get(edge.from).push({ edge, key: edge.to });
    if (adjacency.has(edge.to)) adjacency.get(edge.to).push({ edge, key: edge.from });
  }
  const selected = new Set(seeds);
  const depthByKey = new Map(seeds.map((key) => [key, 0]));
  const queue = [...seeds];
  const maximumDepth = options.maximumDepth ?? 2;
  while (queue.length > 0 && selected.size < maximumEntities) {
    const current = queue.shift();
    const depth = depthByKey.get(current) ?? 0;
    if (depth >= maximumDepth) continue;
    const neighbors = [...(adjacency.get(current) ?? [])].sort(
      (left, right) =>
        left.edge.type.localeCompare(right.edge.type) || left.key.localeCompare(right.key),
    );
    for (const neighbor of neighbors) {
      if (!byKey.has(neighbor.key) || selected.has(neighbor.key)) continue;
      selected.add(neighbor.key);
      depthByKey.set(neighbor.key, depth + 1);
      queue.push(neighbor.key);
      if (selected.size >= maximumEntities) break;
    }
  }
  const entityKeys = [...selected].sort();
  const relationIds = factGraph.relations
    .filter(({ from, to }) => selected.has(from) && selected.has(to))
    .map(({ id }) => id)
    .sort();
  const program = {
    version: 1,
    seeds,
    maximumEntities,
    maximumDepth,
    traversal: 'typed-undirected-neighborhood-v1',
  };
  return {
    signature,
    program,
    programFingerprint: hash(program, 24),
    entityKeys,
    relationIds,
    validatedMemoryUsed: validated.length > 0,
  };
};

const renderMermaid = (factGraph, view, options = {}) => {
  const entities = view.entityKeys.map((key) =>
    factGraph.entities.find((entry) => entry.key === key),
  );
  const indexByKey = new Map(entities.map(({ key }, index) => [key, `n${index}`]));
  const labelFor = (entry) => {
    const attributes = entry.attributes ?? {};
    const detail = attributes.path ?? attributes.description ?? attributes.domain ?? '';
    return [entry.type, entry.id, ...(options.compact ? [] : [detail])].filter(Boolean).join('\n');
  };
  const relations = view.relationIds.map((id) =>
    factGraph.relations.find((entry) => entry.id === id),
  );
  const lines = ['```mermaid', 'flowchart LR'];
  for (const current of entities) {
    lines.push(`  ${indexByKey.get(current.key)}["${escapeMermaid(labelFor(current))}"]`);
  }
  for (const current of relations) {
    const evidence = stableUnique(current.evidence.map(({ kind }) => kind)).join(',');
    const label = [current.type.replaceAll('_', ' '), ...(options.compact ? [] : [evidence])]
      .filter(Boolean)
      .join(': ');
    lines.push(
      `  ${indexByKey.get(current.from)} -->|"${escapeMermaid(label)}"| ${indexByKey.get(current.to)}`,
    );
  }
  lines.push('```');
  return lines.join('\n');
};

const validCache = (value) =>
  value?.schemaVersion === semanticSchemaVersion && value?.engineVersion === semanticEngineVersion;

const readCacheAt = async (path) => {
  try {
    const value = JSON.parse(await readFile(path, 'utf8'));
    return validCache(value) ? value : null;
  } catch {
    return null;
  }
};

const readCache = async (context) => readCacheAt(await cachePath(context));
const delay = (milliseconds) =>
  new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));

const withCacheLock = async (context, operation) => {
  const path = await cachePath(context);
  await mkdir(dirname(path), { recursive: true });
  const lockPath = `${path}.lock`;
  let handle;
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      await delay(10);
    }
  }
  if (!handle) {
    throw new RepoContextError('Semantic cache is busy.', {
      code: 'SEMANTIC_CACHE_BUSY',
    });
  }
  try {
    return await operation(path);
  } finally {
    await handle.close();
    await unlink(lockPath).catch(() => {});
  }
};

const trimEntries = (record, maximum, timestampFor) => {
  const entries = Object.entries(record);
  if (entries.length <= maximum) return record;
  return Object.fromEntries(
    entries
      .sort((left, right) =>
        String(timestampFor(right[1])).localeCompare(String(timestampFor(left[1]))),
      )
      .slice(0, maximum),
  );
};

const pruneCache = (cache, configuration) => {
  cache.views = trimEntries(
    cache.views,
    configuration.maximumViews,
    (value) => value.updatedAt ?? '',
  );
  cache.memory.passive = trimEntries(
    cache.memory.passive,
    configuration.maximumMemoryEntries,
    (value) => value.updatedAt ?? '',
  );
  cache.memory.validated = trimEntries(
    cache.memory.validated,
    configuration.maximumMemoryEntries,
    (value) => value.updatedAt ?? '',
  );
  return cache;
};

const updateCache = async (context, fallback, configuration, update) => {
  try {
    await withCacheLock(context, async (path) => {
      const current = await readCacheAt(path);
      const compatible = current?.evidence?.fingerprint === fallback.evidence.fingerprint;
      const value = compatible ? current : JSON.parse(JSON.stringify(fallback));
      update(value);
      pruneCache(value, configuration);
      const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
        await rename(temporary, path);
      } finally {
        await unlink(temporary).catch(() => {});
      }
    });
    return 'written';
  } catch {
    return 'failed';
  }
};

const emptyCache = (evidence, factGraph) => ({
  schemaVersion: semanticSchemaVersion,
  engineVersion: semanticEngineVersion,
  createdAt: new Date().toISOString(),
  evidence,
  factGraph,
  views: {},
  memory: { passive: {}, validated: {} },
});

const cachedGraph = async (context) => {
  const evidence = await evidenceInventory(context);
  const cached = await readCache(context);
  if (cached?.evidence?.fingerprint === evidence.fingerprint) {
    return { cache: cached, factGraph: cached.factGraph, factStatus: 'hit' };
  }
  const factGraph = await buildFactGraph(context, evidence);
  const replacement = emptyCache(evidence, factGraph);
  if (cached?.memory) {
    replacement.memory.passive = cached.memory.passive ?? {};
    const available = new Set(factGraph.entities.map(({ key }) => key));
    replacement.memory.validated = Object.fromEntries(
      Object.entries(cached.memory.validated ?? {}).flatMap(([signature, entry]) => {
        const entityKeys = (entry.entityKeys ?? []).filter((key) => available.has(key));
        return entityKeys.length > 0 ? [[signature, { ...entry, entityKeys }]] : [];
      }),
    );
  }
  return {
    cache: replacement,
    factGraph,
    factStatus: cached ? 'invalidated' : 'miss',
  };
};

export const createSemanticContext = async (context, query, options = {}) => {
  const enabled = options.enabled ?? context.config.semantic.enabled;
  if (!enabled) return null;
  const configuration = { ...context.config.semantic, ...options };
  const { cache, factGraph, factStatus } = await cachedGraph(context);
  let selected = null;
  const initialMaximum = configuration.maximumEntities;
  const initialView = selectView(factGraph, query, cache.memory, configuration);
  if (!initialView) return null;
  for (const compact of [false, true]) {
    for (let maximumEntities = initialMaximum; maximumEntities >= 1; maximumEntities -= 1) {
      const view = selectView(factGraph, query, cache.memory, {
        ...configuration,
        maximumEntities,
      });
      if (!view) return null;
      const stored = cache.views[view.programFingerprint];
      const renderKey = `mermaid-${compact ? 'compact' : 'full'}-v${rendererVersion}`;
      const cachedText =
        stored?.factGraphFingerprint === factGraph.fingerprint ? stored.renders?.[renderKey] : null;
      const text = cachedText ?? renderMermaid(factGraph, view, { compact });
      const referenceTokens = countReferenceTokens(text);
      if (referenceTokens <= configuration.maximumTokens) {
        selected = {
          compact,
          view,
          stored,
          renderKey,
          text,
          referenceTokens,
          viewStatus: stored ? 'hit' : 'miss',
          renderStatus: cachedText ? 'hit' : 'miss',
        };
        break;
      }
    }
    if (selected) break;
  }
  if (!selected) return null;
  const updatedAt = new Date().toISOString();
  const persistence = await updateCache(context, cache, configuration, (latest) => {
    const priorView = latest.views[selected.view.programFingerprint];
    latest.views[selected.view.programFingerprint] = {
      factGraphFingerprint: factGraph.fingerprint,
      entityKeys: selected.view.entityKeys,
      relationIds: selected.view.relationIds,
      program: selected.view.program,
      renders: {
        ...(priorView?.renders ?? {}),
        [selected.renderKey]: selected.text,
      },
      uses: (priorView?.uses ?? 0) + 1,
      updatedAt,
    };
    if (configuration.learning === 'passive') {
      const prior = latest.memory.passive[selected.view.signature] ?? { uses: 0 };
      latest.memory.passive[selected.view.signature] = {
        uses: prior.uses + 1,
        lastViewFingerprint: selected.view.programFingerprint,
        updatedAt,
      };
    }
  });
  return {
    schemaVersion: 1,
    format: 'mermaid',
    encoding: selected.compact ? 'compact' : 'full',
    text: selected.text,
    referenceTokens: selected.referenceTokens,
    facts: {
      entities: selected.view.entityKeys.length,
      relations: selected.view.relationIds.length,
      truncated: selected.view.entityKeys.length < initialView.entityKeys.length,
    },
    cache: {
      facts: factStatus,
      view: selected.viewStatus,
      render: selected.renderStatus,
      persistence,
    },
    learning: {
      mode: configuration.learning,
      querySignature: selected.view.signature,
      validatedMemoryUsed: selected.view.validatedMemoryUsed,
    },
  };
};

export const recordSemanticFeedback = async (context, query, usefulPaths) => {
  if (!context.config.semantic.enabled || !Array.isArray(usefulPaths) || usefulPaths.length === 0) {
    return { status: 'disabled', associations: 0 };
  }
  try {
    const { cache, factGraph } = await cachedGraph(context);
    const direct = new Set(
      factGraph.entities
        .filter((entry) => {
          const entityPath = entry.attributes?.path;
          return (
            entityPath &&
            usefulPaths.some(
              (usefulPath) => usefulPath === entityPath || usefulPath.startsWith(`${entityPath}/`),
            )
          );
        })
        .map(({ key }) => key),
    );
    if (direct.size === 0) return { status: 'unmatched', associations: 0 };
    const entityKeys = new Set(direct);
    for (const edge of factGraph.relations) {
      if (edge.type === 'points_to' && direct.has(edge.to)) entityKeys.add(edge.from);
      if (edge.type === 'belongs_to' && direct.has(edge.from)) entityKeys.add(edge.to);
    }
    const orderedEntityKeys = [...entityKeys].sort((left, right) => {
      const typeFor = (key) => factGraph.entities.find((entry) => entry.key === key)?.type;
      const priority = { artifact: 0, workspace: 0, concept: 1, domain: 1 };
      return (
        (priority[typeFor(left)] ?? 2) - (priority[typeFor(right)] ?? 2) ||
        left.localeCompare(right)
      );
    });
    const signature = querySignature(query);
    const evidenceId = hash(stableUnique(usefulPaths).join('|'), 24);
    const updatedAt = new Date().toISOString();
    let status = 'recorded';
    const persistence = await updateCache(context, cache, context.config.semantic, (latest) => {
      const prior = latest.memory.validated[signature] ?? {
        entityKeys: [],
        evidenceIds: [],
        confirmations: 0,
      };
      const alreadyRecorded = prior.evidenceIds?.includes(evidenceId);
      status = alreadyRecorded ? 'unchanged' : 'recorded';
      latest.memory.validated[signature] = {
        entityKeys: uniqueInOrder([...orderedEntityKeys, ...prior.entityKeys]),
        evidenceIds: uniqueInOrder([...(prior.evidenceIds ?? []), evidenceId]),
        confirmations: prior.confirmations + (alreadyRecorded ? 0 : 1),
        updatedAt,
      };
    });
    return {
      status: persistence === 'failed' ? 'failed' : status,
      associations: orderedEntityKeys.length,
    };
  } catch {
    return { status: 'failed', associations: 0 };
  }
};

export const clearSemanticContextCache = async (context) => {
  const path = await cachePath(context);
  try {
    await unlink(path);
    return {
      schemaVersion: 1,
      command: 'semantic cache clean',
      status: 'removed',
      storage: 'local',
    };
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return {
        schemaVersion: 1,
        command: 'semantic cache clean',
        status: 'missing',
        storage: 'local',
      };
    }
    throw error;
  }
};
