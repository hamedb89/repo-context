import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  countReferenceTokens,
  estimateTextTokens,
  loadRepoContext,
  readRepositoryFile,
  referenceTokenEstimator,
  repositorySourceState,
  tokenEstimator,
  workspaceGraph,
} from '../packages/repo-context/src/index.js';
import {
  ContextAlgebra,
  enumerateCombinations,
  rankPreferredCombinations,
} from './context-algebra.js';
import { buildRepositoryTopology } from './markdown-diagram-context.js';

const formats = ['json', 'markdown-edge-list', 'mermaid'];
const mermaidTypes = new Set(['flowchart', 'mindmap', 'erDiagram']);
const rounded = (value) => Number(value.toFixed(2));
const hash = (value, length = 64) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex')
    .slice(0, length);

const markdownEscape = (value) =>
  String(value).replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('|', '\\|');

const mermaidEscape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\n', '&#10;');

const diagram = ({ id, lens, relation, mermaidType, title, root = null, nodes, edges }) => ({
  schemaVersion: 1,
  id,
  lens,
  relation,
  mermaidType,
  title,
  root,
  nodes,
  edges,
});

const edgeKey = ({ from, to, relation }) => `${from}\0${to}\0${relation}`;

const createSemanticAlgebra = () =>
  new ContextAlgebra()
    .defineEntityType('Workspace', {
      requiredAttributes: ['ref', 'domain', 'path'],
    })
    .defineEntityType('Router')
    .defineEntityType('Route', { requiredAttributes: ['ref'] })
    .defineEntityType('Concept', { requiredAttributes: ['ref'] })
    .defineEntityType('EvidenceGroup', { requiredAttributes: ['ref'] })
    .defineEntityType('Domain', { requiredAttributes: ['ref'] })
    .defineEntityType('Artifact', { requiredAttributes: ['ref', 'artifactKind'] })
    .defineEntityType('Table', { requiredAttributes: ['ref'] })
    .defineRelationType('depends_on', {
      from: ['Workspace'],
      to: ['Workspace'],
      renderers: ['flowchart', 'edge-list'],
    })
    .defineRelationType('declares_route', {
      from: ['Router'],
      to: ['Route'],
      renderers: ['flowchart', 'edge-list'],
    })
    .defineRelationType('contains', {
      from: ['Concept', 'EvidenceGroup'],
      to: ['EvidenceGroup', 'Domain', 'Artifact'],
      renderers: ['mindmap', 'flowchart', 'edge-list'],
    })
    .defineRelationType('foreign_key', {
      from: ['Table'],
      to: ['Table'],
      renderers: ['erDiagram', 'flowchart', 'edge-list'],
    });

const algebraEvidence = (kind, source = kind) => ({ kind, source });

const diagramFromSelection = (algebra, selection, metadata, mappers) => {
  const projected = algebra.project(selection);
  const refByKey = new Map(
    projected.entities.map((entity) => [entity.key, mappers.node(entity).ref]),
  );
  const value = validateSemanticDiagram(
    diagram({
      ...metadata,
      nodes: projected.entities.map(mappers.node),
      edges: projected.relations.map((relation) =>
        mappers.edge(relation, refByKey.get(relation.from), refByKey.get(relation.to)),
      ),
    }),
  );
  Object.defineProperty(value, 'facts', {
    enumerable: false,
    value: {
      ids: projected.factIds,
      fingerprint: projected.fingerprint,
    },
  });
  return value;
};

export const validateSemanticDiagram = (value) => {
  if (!mermaidTypes.has(value.mermaidType)) {
    throw new Error(`Unsupported Mermaid type "${value.mermaidType}".`);
  }
  const refs = new Set();
  for (const node of value.nodes) {
    if (refs.has(node.ref)) throw new Error(`Duplicate diagram node "${node.ref}".`);
    refs.add(node.ref);
  }
  for (const edge of value.edges) {
    if (!refs.has(edge.from) || !refs.has(edge.to)) {
      throw new Error(`Diagram edge "${edge.from}" -> "${edge.to}" is unresolved.`);
    }
  }
  if (value.mermaidType === 'mindmap') {
    if (!value.root || !refs.has(value.root)) throw new Error('Mindmap requires a valid root.');
    const parents = new Map();
    const children = new Map(value.nodes.map(({ ref }) => [ref, []]));
    for (const edge of value.edges) {
      if (edge.relation !== 'contains') {
        throw new Error('Mindmap edges must use the contains relation.');
      }
      if (parents.has(edge.to)) throw new Error(`Mindmap node "${edge.to}" has multiple parents.`);
      parents.set(edge.to, edge.from);
      children.get(edge.from).push(edge.to);
    }
    const visited = new Set();
    const queue = [value.root];
    while (queue.length > 0) {
      const current = queue.shift();
      if (visited.has(current)) throw new Error('Mindmap contains a cycle.');
      visited.add(current);
      queue.push(...children.get(current));
    }
    if (visited.size !== value.nodes.length) throw new Error('Mindmap contains unreachable nodes.');
  }
  if (value.mermaidType === 'erDiagram') {
    for (const node of value.nodes) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(node.ref)) {
        throw new Error(`ER entity "${node.ref}" is not a safe Mermaid identifier.`);
      }
    }
    for (const edge of value.edges) {
      if (!/^(?:\|\||o\|)--(?:o\{|o\||\|\|)$/.test(edge.cardinality ?? '')) {
        throw new Error(`ER edge "${edge.from}" -> "${edge.to}" has invalid cardinality.`);
      }
    }
  }
  return value;
};

export const buildWorkspaceLens = (topology, spec) => {
  const algebra = createSemanticAlgebra();
  const byRef = new Map();
  for (const node of topology.nodes) {
    const fact = algebra.addEntity(
      'Workspace',
      node.id,
      {
        ref: node.ref,
        domain: node.domain,
        path: node.path,
      },
      {
        evidence: algebraEvidence('repository-map'),
      },
    );
    byRef.set(node.ref, fact.key);
  }
  for (const edge of topology.edges) {
    const sources = edge.sources.length > 0 ? edge.sources : ['unclassified'];
    algebra.addRelation(
      'depends_on',
      byRef.get(edge.from),
      byRef.get(edge.to),
      {
        sources,
      },
      {
        evidence: sources.map((source) => algebraEvidence(source)),
      },
    );
  }
  const bindings = [
    {
      name: 'F',
      op: 'entities',
      type: 'Workspace',
      where: { domain: { in: spec.domains ?? [] } },
    },
  ];
  let entityBinding = 'F';
  if (spec.include === 'dependencies' || spec.include === 'neighbors') {
    bindings.push({
      name: 'D',
      op: 'traverse',
      from: 'F',
      relation: 'depends_on',
      direction: 'out',
      depth: 1,
    });
    entityBinding = 'D';
  }
  if (spec.include === 'dependents' || spec.include === 'neighbors') {
    bindings.push({
      name: 'I',
      op: 'traverse',
      from: 'F',
      relation: 'depends_on',
      direction: 'in',
      depth: 1,
    });
    entityBinding = 'I';
  }
  if (spec.include === 'neighbors') {
    bindings.push({
      name: 'N',
      op: 'union',
      inputs: ['F', 'D', 'I'],
    });
    entityBinding = 'N';
  }
  bindings.push({
    name: 'E',
    op: 'induced',
    entities: entityBinding,
    relations: ['depends_on'],
  });
  const evaluated = algebra.evaluate({
    version: 1,
    bindings,
    emit: 'E',
    renderAs: 'flowchart',
  });
  const focusKeys = evaluated.bindings.get('F').entityKeys;
  if (focusKeys.size === 0) throw new Error(`Workspace lens "${spec.id}" selected no nodes.`);
  return diagramFromSelection(
    algebra,
    evaluated.result,
    {
      id: spec.id,
      lens: spec.lens,
      relation: 'workspace-dependency',
      mermaidType: 'flowchart',
      title: spec.title ?? spec.id,
    },
    {
      node: (entity) => ({
        ref: entity.attributes.ref,
        kind: focusKeys.has(entity.key) ? 'focus-workspace' : 'boundary-workspace',
        label: `${entity.id}\n${entity.attributes.domain}\n${entity.attributes.path}`,
      }),
      edge: (relation, from, to) => ({
        from,
        to,
        relation: 'depends-on',
        label: relation.attributes.sources.join(','),
      }),
    },
  );
};

export const buildReactRouterView = (source, spec) => {
  const routes = [];
  const matcher = /\b(index|route)\(\s*(['"])(.*?)\2(?:\s*,\s*(['"])(.*?)\4)?\s*\)/g;
  for (const match of source.matchAll(matcher)) {
    const indexRoute = match[1] === 'index';
    routes.push({
      path: indexRoute ? '/' : match[3],
      module: indexRoute ? match[3] : match[5],
      kind: indexRoute ? 'index-route' : 'route',
    });
  }
  if (routes.length === 0) throw new Error(`Route lens "${spec.id}" found no routes.`);
  const algebra = createSemanticAlgebra();
  const evidence = algebraEvidence('react-router-route-table');
  const router = algebra.addEntity(
    'Router',
    spec.id,
    {
      ref: 'router',
    },
    { evidence },
  );
  routes.forEach((route, index) => {
    const routeFact = algebra.addEntity(
      'Route',
      `${spec.id}:${index}`,
      {
        ref: `r${index}`,
        routeKind: route.kind,
        path: route.path,
        module: route.module,
      },
      { evidence },
    );
    algebra.addRelation(
      'declares_route',
      router.key,
      routeFact.key,
      {
        routeKind: route.kind,
      },
      { evidence },
    );
  });
  const { result } = algebra.evaluate({
    version: 1,
    bindings: [{ name: 'A', op: 'all' }],
    emit: 'A',
    renderAs: 'flowchart',
  });
  return diagramFromSelection(
    algebra,
    result,
    {
      id: spec.id,
      lens: spec.lens ?? 'frontend',
      relation: 'route-declaration',
      mermaidType: 'flowchart',
      title: spec.title ?? spec.id,
    },
    {
      node: (entity) =>
        entity.type === 'Router'
          ? { ref: 'router', kind: 'route-table', label: 'router' }
          : {
              ref: entity.attributes.ref,
              kind: entity.attributes.routeKind,
              label: `${entity.attributes.path}\n${entity.attributes.module}`,
            },
      edge: (relation, from, to) => ({
        from,
        to,
        relation: 'declares-route',
        label: relation.attributes.routeKind,
      }),
    },
  );
};

export const buildConceptMindmap = (map, spec) => {
  const concept = (map.concepts ?? []).find(({ id }) => id === spec.concept);
  if (!concept) throw new Error(`Unknown repository concept "${spec.concept}".`);
  const groups = [
    ['domains', 'domain', concept.domains ?? []],
    ['entry-points', 'entry-point', concept.entryPoints ?? []],
    ['contracts', 'contract', concept.contracts ?? []],
    ['tests', 'test', concept.tests ?? []],
  ].filter(([, , values]) => values.length > 0);
  const algebra = createSemanticAlgebra();
  const evidence = algebraEvidence('repository-map-concept');
  const conceptFact = algebra.addEntity(
    'Concept',
    concept.id,
    {
      ref: 'concept',
    },
    { evidence },
  );
  for (const [groupId, artifactKind, values] of groups) {
    const groupRef = `group_${groupId.replaceAll('-', '_')}`;
    const group = algebra.addEntity(
      'EvidenceGroup',
      `${concept.id}:${groupId}`,
      {
        ref: groupRef,
        label: groupId,
      },
      { evidence },
    );
    algebra.addRelation('contains', conceptFact.key, group.key, {}, { evidence });
    values.forEach((value, index) => {
      const ref = `${groupRef}_${index}`;
      const type = artifactKind === 'domain' ? 'Domain' : 'Artifact';
      const leaf = algebra.addEntity(
        type,
        `${concept.id}:${groupId}:${value}`,
        {
          ref,
          artifactKind,
          label: value,
        },
        { evidence },
      );
      algebra.addRelation('contains', group.key, leaf.key, {}, { evidence });
    });
  }
  const { result } = algebra.evaluate({
    version: 1,
    bindings: [{ name: 'A', op: 'all' }],
    emit: 'A',
    renderAs: 'mindmap',
  });
  return diagramFromSelection(
    algebra,
    result,
    {
      id: spec.id,
      lens: spec.lens ?? 'concept',
      relation: 'evidence-hierarchy',
      mermaidType: 'mindmap',
      title: spec.title ?? spec.id,
      root: 'concept',
    },
    {
      node: (entity) => {
        if (entity.type === 'Concept') {
          return { ref: 'concept', kind: 'concept', label: entity.id };
        }
        if (entity.type === 'EvidenceGroup') {
          return {
            ref: entity.attributes.ref,
            kind: 'evidence-group',
            label: entity.attributes.label,
          };
        }
        return {
          ref: entity.attributes.ref,
          kind: entity.type === 'Domain' ? 'domain' : entity.attributes.artifactKind,
          label: entity.attributes.label,
        };
      },
      edge: (_relation, from, to) => ({
        from,
        to,
        relation: 'contains',
        label: '',
      }),
    },
  );
};

const foreignKeys = (snapshot) =>
  Object.values(snapshot.tables ?? {}).flatMap((table) =>
    Object.values(table.foreignKeys ?? {}).map((foreignKey) => ({
      ...foreignKey,
      tableFrom: foreignKey.tableFrom ?? table.name,
    })),
  );

const childIsUnique = (table, columns) => {
  if (columns.length === 1 && table.columns?.[columns[0]]?.primaryKey) return true;
  const candidates = [
    ...Object.values(table.indexes ?? {}).filter(({ isUnique }) => isUnique),
    ...Object.values(table.uniqueConstraints ?? {}),
  ];
  return candidates.some(
    (candidate) => JSON.stringify(candidate.columns ?? []) === JSON.stringify(columns),
  );
};

export const buildDrizzleErView = (snapshot, spec) => {
  const algebra = createSemanticAlgebra();
  const evidence = algebraEvidence('drizzle-snapshot');
  const tableByName = new Map();
  for (const name of Object.keys(snapshot.tables ?? {}).sort()) {
    tableByName.set(
      name,
      algebra.addEntity(
        'Table',
        name,
        {
          ref: name,
        },
        { evidence },
      ),
    );
  }
  for (const key of foreignKeys(snapshot)) {
    const child = snapshot.tables[key.tableFrom];
    const nullable = key.columnsFrom.some((column) => !child.columns?.[column]?.notNull);
    const unique = childIsUnique(child, key.columnsFrom);
    algebra.addRelation(
      'foreign_key',
      tableByName.get(key.tableTo)?.key,
      tableByName.get(key.tableFrom)?.key,
      {
        label: `${key.columnsFrom.join(',')}→${key.columnsTo.join(',')}`,
        cardinality: `${nullable ? 'o|' : '||'}--${unique ? 'o|' : 'o{'}`,
      },
      { evidence },
    );
  }
  const bindings =
    (spec.seeds ?? []).length === 0
      ? [
          {
            name: 'N',
            op: 'entities',
            type: 'Table',
          },
        ]
      : [
          {
            name: 'S',
            op: 'entities',
            type: 'Table',
            where: { id: { in: spec.seeds } },
          },
          {
            name: 'N',
            op: 'traverse',
            from: 'S',
            relation: 'foreign_key',
            direction: 'both',
            depth: spec.hops ?? 0,
          },
        ];
  bindings.push({
    name: 'E',
    op: 'induced',
    entities: 'N',
    relations: ['foreign_key'],
  });
  const evaluated = algebra.evaluate({
    version: 1,
    bindings,
    emit: 'E',
    renderAs: 'erDiagram',
  });
  if (
    (spec.seeds ?? []).length > 0 &&
    evaluated.bindings.get('S').entityKeys.size !== spec.seeds.length
  ) {
    throw new Error('One or more Drizzle seed tables are unknown.');
  }
  return diagramFromSelection(
    algebra,
    evaluated.result,
    {
      id: spec.id,
      lens: spec.lens ?? 'data',
      relation: 'foreign-key',
      mermaidType: 'erDiagram',
      title: spec.title ?? spec.id,
    },
    {
      node: (entity) => ({
        ref: entity.attributes.ref,
        kind: 'table',
        label: entity.id,
      }),
      edge: (relation, from, to) => ({
        from,
        to,
        relation: 'foreign-key',
        label: relation.attributes.label,
        cardinality: relation.attributes.cardinality,
      }),
    },
  );
};

const renderJson = (value) => JSON.stringify(value);

const renderMarkdown = (value) => {
  const lines = [
    `# ${value.title}`,
    '',
    `Lens: ${value.lens}`,
    `Relation: ${value.relation}`,
    `Diagram: ${value.mermaidType}`,
    '',
    '## Nodes: ref | kind | label',
    ...value.nodes.map(
      (node) => `- ${[node.ref, node.kind, node.label].map(markdownEscape).join(' | ')}`,
    ),
    '',
    '## Edges: from -> to | relation | label | cardinality',
    ...value.edges.map(
      (edge) =>
        `- ${edge.from} -> ${edge.to} | ${edge.relation} | ${markdownEscape(edge.label)} | ${edge.cardinality ?? ''}`,
    ),
  ];
  return lines.join('\n');
};

const renderFlowchart = (value) =>
  [
    '```mermaid',
    'flowchart LR',
    ...value.nodes.map(
      (node) => `  ${node.ref}["${mermaidEscape(`${node.kind}\n${node.label}`)}"]`,
    ),
    ...value.edges.map(
      (edge) =>
        `  ${edge.from} -->|"${mermaidEscape(`${edge.relation}${edge.label ? `: ${edge.label}` : ''}`)}"| ${edge.to}`,
    ),
    '```',
  ].join('\n');

const renderMindmap = (value) => {
  const nodeByRef = new Map(value.nodes.map((node) => [node.ref, node]));
  const children = new Map(value.nodes.map(({ ref }) => [ref, []]));
  for (const edge of value.edges) children.get(edge.from).push(edge.to);
  const lines = ['```mermaid', 'mindmap'];
  const visit = (ref, depth) => {
    const node = nodeByRef.get(ref);
    lines.push(`${'  '.repeat(depth)}${ref}["${mermaidEscape(`${node.kind}: ${node.label}`)}"]`);
    for (const child of children.get(ref)) visit(child, depth + 1);
  };
  visit(value.root, 1);
  lines.push('```');
  return lines.join('\n');
};

const renderErDiagram = (value) =>
  [
    '```mermaid',
    'erDiagram',
    ...value.nodes.map((node) => `  ${node.ref} {}`),
    ...value.edges.map(
      (edge) => `  ${edge.from} ${edge.cardinality} ${edge.to} : "${mermaidEscape(edge.label)}"`,
    ),
    '```',
  ].join('\n');

const renderMermaid = (value) => {
  if (value.mermaidType === 'flowchart') return renderFlowchart(value);
  if (value.mermaidType === 'mindmap') return renderMindmap(value);
  return renderErDiagram(value);
};

export const renderSemanticDiagram = (value, format) => {
  validateSemanticDiagram(value);
  if (format === 'json') return renderJson(value);
  if (format === 'markdown-edge-list') return renderMarkdown(value);
  if (format === 'mermaid') return renderMermaid(value);
  throw new Error(`Unknown semantic diagram format "${format}".`);
};

const mermaidCoverage = (value, text) => {
  const lines = text.split('\n');
  if (value.mermaidType === 'flowchart') {
    return {
      nodes: lines.filter((line) => /^  \w+\["/.test(line)).length,
      edges: lines.filter((line) => / -->\|"/.test(line)).length,
    };
  }
  if (value.mermaidType === 'mindmap') {
    return {
      nodes: lines.filter((line) => /^\s+\w+\["/.test(line)).length,
      edges: Math.max(0, lines.filter((line) => /^\s+\w+\["/.test(line)).length - 1),
    };
  }
  return {
    nodes: lines.filter((line) => /^  \w+ \{\}$/.test(line)).length,
    edges: lines.filter((line) => /^  \w+ (?:\|\||o\|)--(?:o\{|o\||\|\|) \w+ : "/.test(line))
      .length,
  };
};

export const measureSemanticDiagram = (value) => {
  const variants = {};
  for (const format of formats) {
    const text = renderSemanticDiagram(value, format);
    variants[format] = {
      utf8Bytes: Buffer.byteLength(text, 'utf8'),
      estimatedTokens: estimateTextTokens(text),
      referenceTokens: countReferenceTokens(text),
      lines: text.split('\n').length,
    };
    if (format === 'mermaid') {
      const coverage = mermaidCoverage(value, text);
      variants[format].renderedNodes = coverage.nodes;
      variants[format].renderedEdges = coverage.edges;
      variants[format].exactStructuralCoverage =
        coverage.nodes === value.nodes.length && coverage.edges === value.edges.length;
    }
  }
  const baseline = variants.json.referenceTokens;
  for (const format of formats) {
    variants[format].referenceTokenDeltaVsJson = variants[format].referenceTokens - baseline;
    variants[format].referenceTokenReductionPercentVsJson =
      baseline === 0
        ? 0
        : rounded(((baseline - variants[format].referenceTokens) / baseline) * 100);
  }
  return {
    nodes: value.nodes.length,
    edges: value.edges.length,
    variants,
  };
};

const bundlePolicies = {
  json: () => 'json',
  'native-mermaid': () => 'mermaid',
  'compact-mixed': (value) =>
    value.relation === 'workspace-dependency' ? 'markdown-edge-list' : 'mermaid',
};

export const renderSemanticBundle = (components, policy) =>
  components
    .map(({ id, value }) => {
      if (!bundlePolicies[policy]) throw new Error(`Unknown bundle policy "${policy}".`);
      const format = bundlePolicies[policy](value);
      return `## ${id}\n\n${renderSemanticDiagram(value, format)}`;
    })
    .join('\n\n');

const paretoCandidate = (candidate, candidates, policy) =>
  !candidates.some((other) => {
    if (other === candidate) return false;
    const atLeastFacts = other.uniqueFacts >= candidate.uniqueFacts;
    const noMoreTokens =
      other.policies[policy].referenceTokens <= candidate.policies[policy].referenceTokens;
    const strict =
      other.uniqueFacts > candidate.uniqueFacts ||
      other.policies[policy].referenceTokens < candidate.policies[policy].referenceTokens;
    return atLeastFacts && noMoreTokens && strict;
  });

export const measureViewCombinations = (viewArtifacts, setSpecs = []) => {
  const byId = new Map(viewArtifacts.map((entry) => [entry.id, entry]));
  const sets = setSpecs.map((spec) => {
    const unknown = (spec.components ?? []).filter((id) => !byId.has(id));
    if (unknown.length > 0) {
      throw new Error(
        `Combination set "${spec.id}" references unknown views: ${unknown.join(', ')}.`,
      );
    }
    const combinations = rankPreferredCombinations(
      enumerateCombinations(spec.components, {
        minimumSize: spec.minimumComponents ?? 1,
        maximumSize: spec.maximumComponents ?? spec.components.length,
        required: spec.required ?? [],
      }),
      spec.preferred ?? [],
    );
    const candidates = combinations.map((ids, index) => {
      const components = ids.map((id) => byId.get(id));
      const allFactIds = components.flatMap(({ value }) => value.facts?.ids ?? []);
      const uniqueFacts = new Set(allFactIds).size;
      const policies = Object.fromEntries(
        Object.keys(bundlePolicies).map((policy) => {
          const text = renderSemanticBundle(components, policy);
          return [
            policy,
            {
              estimatedTokens: estimateTextTokens(text),
              referenceTokens: countReferenceTokens(text),
            },
          ];
        }),
      );
      return {
        rank: index + 1,
        components: ids,
        uniqueFacts,
        duplicateFacts: allFactIds.length - uniqueFacts,
        policies,
      };
    });
    for (const candidate of candidates) {
      for (const policy of Object.keys(bundlePolicies)) {
        candidate.policies[policy].serializationPareto = paretoCandidate(
          candidate,
          candidates,
          policy,
        );
      }
    }
    return {
      id: spec.id,
      candidates: candidates.length,
      preferred: spec.preferred ?? [],
      results: candidates,
    };
  });
  return {
    policies: Object.keys(bundlePolicies),
    sets: sets.length,
    candidates: sets.reduce((total, set) => total + set.candidates, 0),
    results: sets,
  };
};

export const buildSemanticView = async (context, graphInput, topology, spec) => {
  if (spec.type === 'workspace-flow') {
    return {
      value: buildWorkspaceLens(topology, spec),
      evidence: JSON.stringify({
        map: graphInput.map,
        workspaces: graphInput.workspaces.map(({ id, dependencyIds }) => ({
          id,
          dependencyIds,
        })),
      }),
      evidenceKind: 'repository-map-and-workspace-manifests',
    };
  }
  if (spec.type === 'react-router-flow') {
    const source = await readRepositoryFile(context, spec.path, 'utf8');
    return {
      value: buildReactRouterView(source, spec),
      evidence: source,
      evidenceKind: 'react-router-route-table',
    };
  }
  if (spec.type === 'concept-mindmap') {
    return {
      value: buildConceptMindmap(graphInput.map, spec),
      evidence: JSON.stringify(graphInput.map.concepts ?? []),
      evidenceKind: 'repository-map-concept',
    };
  }
  if (spec.type === 'drizzle-er') {
    const source = await readRepositoryFile(context, spec.path, 'utf8');
    return {
      value: buildDrizzleErView(JSON.parse(source), spec),
      evidence: source,
      evidenceKind: 'drizzle-snapshot',
    };
  }
  throw new Error(`Unknown semantic diagram view type "${spec.type}".`);
};

export const runSemanticMermaidExperiment = async (target, specs, options = {}) => {
  if (!Array.isArray(specs) || specs.length === 0) {
    throw new Error('At least one semantic diagram view is required.');
  }
  const context = await loadRepoContext(target.root, { configPath: target.config });
  const [graphInput, source] = await Promise.all([
    workspaceGraph(context),
    repositorySourceState(context),
  ]);
  const topology = buildRepositoryTopology(graphInput);
  const views = [];
  const viewArtifacts = [];
  for (const spec of specs) {
    const built = await buildSemanticView(context, graphInput, topology, spec);
    viewArtifacts.push({ id: spec.id, value: built.value });
    views.push({
      id: spec.id,
      lens: built.value.lens,
      relation: built.value.relation,
      mermaidType: built.value.mermaidType,
      specFingerprint: hash(spec, 24),
      evidence: {
        kind: built.evidenceKind,
        fingerprint: hash(built.evidence, 24),
      },
      facts: {
        count: built.value.facts.ids.length,
        fingerprint: built.value.facts.fingerprint,
      },
      ...measureSemanticDiagram(built.value),
    });
  }
  const targetFingerprint = hash(
    {
      commit: source.commit,
      dirty: source.dirty,
      dirtyFingerprint: source.dirtyFingerprint,
    },
    24,
  );
  const effectiveOptions = {
    formats,
    selectionEngine: 'typed-context-algebra-v1',
    adapters: [...new Set(specs.map(({ type }) => type))].sort(),
    combinationPolicies: Object.keys(bundlePolicies),
    combinationSets: options.combinationSets?.length ?? 0,
    unsupportedWithoutExplicitEvidence: ['runtime-sequence', 'state-transition'],
  };
  const manifestFingerprint = hash({
    target: { id: target.id, fingerprint: targetFingerprint },
    views: views.map(({ id, specFingerprint, evidence }) => ({
      id,
      specFingerprint,
      evidenceFingerprint: evidence.fingerprint,
    })),
  });
  const variantTotals = Object.fromEntries(
    formats.map((format) => {
      const referenceTokens = views.reduce(
        (total, view) => total + view.variants[format].referenceTokens,
        0,
      );
      const jsonReferenceTokens = views.reduce(
        (total, view) => total + view.variants.json.referenceTokens,
        0,
      );
      return [
        format,
        {
          referenceTokens,
          referenceTokenDeltaVsJson: referenceTokens - jsonReferenceTokens,
          referenceTokenReductionPercentVsJson:
            jsonReferenceTokens === 0
              ? 0
              : rounded(((jsonReferenceTokens - referenceTokens) / jsonReferenceTokens) * 100),
        },
      ];
    }),
  );
  return {
    schemaVersion: 1,
    experiment: 'semantic-mermaid-views',
    timestamp: options.timestamp ?? new Date().toISOString(),
    safety: {
      sourcePersisted: false,
      sourceIncludedInResult: false,
      targetPathIncludedInResult: false,
      diagramLabelsIncludedInResult: false,
    },
    tokenizers: {
      directional: tokenEstimator,
      reference: referenceTokenEstimator,
    },
    effectiveOptions,
    evidence: {
      manifestSha256: manifestFingerprint,
      runFingerprint: hash({ manifestFingerprint, effectiveOptions }, 24),
    },
    limitations: [
      'Token volume and deterministic structural coverage are measured; model comprehension is not.',
      'Workspace lenses depend on explicitly selected mapped domains.',
      'Route extraction supports direct React Router index() and route() declarations.',
      'ER cardinality is derived from Drizzle nullability and uniqueness metadata.',
    ],
    target: {
      id: target.id,
      snapshotFingerprint: targetFingerprint,
    },
    totals: {
      views: views.length,
      nodes: views.reduce((total, view) => total + view.nodes, 0),
      edges: views.reduce((total, view) => total + view.edges, 0),
      exactMermaidStructuralCoverage: views.filter(
        (view) => view.variants.mermaid.exactStructuralCoverage,
      ).length,
      variants: variantTotals,
    },
    views,
    combinations: measureViewCombinations(viewArtifacts, options.combinationSets ?? []),
  };
};

const parseArguments = (args) => {
  let target = null;
  let specPath = null;
  let output = null;
  let pretty = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--target') {
      const value = args[++index];
      const separator = value?.indexOf('=') ?? -1;
      if (separator < 1 || separator === value.length - 1) {
        throw new Error('--target requires <opaque-id>=<repository-root>.');
      }
      target = { id: value.slice(0, separator), root: value.slice(separator + 1) };
    } else if (argument === '--spec') {
      specPath = args[++index];
    } else if (argument === '--output') {
      output = args[++index];
    } else if (argument === '--pretty') {
      pretty = true;
    } else {
      throw new Error(`Unknown argument "${argument}".`);
    }
  }
  if (!target) throw new Error('--target is required.');
  if (!specPath) throw new Error('--spec is required.');
  return { target, specPath, output, pretty };
};

const main = async () => {
  const { target, specPath, output, pretty } = parseArguments(process.argv.slice(2));
  const absoluteSpecPath = isAbsolute(specPath) ? specPath : resolve(specPath);
  const spec = JSON.parse(await readFile(absoluteSpecPath, 'utf8'));
  if (spec.version !== 1 || !Array.isArray(spec.views)) {
    throw new Error('Semantic diagram spec requires version 1 and a views array.');
  }
  const result = await runSemanticMermaidExperiment(target, spec.views, {
    combinationSets: spec.combinationSets,
  });
  const serialized = `${JSON.stringify(result, null, pretty ? 2 : undefined)}\n`;
  if (output) {
    const absoluteOutput = resolve(output);
    await mkdir(dirname(absoluteOutput), { recursive: true });
    await writeFile(absoluteOutput, serialized);
  }
  process.stdout.write(serialized);
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
