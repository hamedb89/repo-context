import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  countReferenceTokens,
  estimateTextTokens,
  loadRepoContext,
  referenceTokenEstimator,
  repositorySourceState,
  tokenEstimator,
  workspaceGraph,
} from '../packages/repo-context/src/index.js';

const formats = ['json', 'markdown-edge-list', 'mermaid'];
const rounded = (value) => Number(value.toFixed(2));
const average = (values) =>
  values.length === 0
    ? 0
    : rounded(values.reduce((total, value) => total + value, 0) / values.length);
const percentile = (values, fraction) => {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1)];
};
const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
};
const stableJson = (value) => JSON.stringify(stableValue(value));
const hashJson = (value, length = 64) =>
  createHash('sha256').update(stableJson(value)).digest('hex').slice(0, length);

const markdownEscape = (value) =>
  String(value).replaceAll('\\', '\\\\').replaceAll('\n', '\\n').replaceAll('|', '\\|');

const markdownUnescape = (value) => {
  let result = '';
  for (let index = 0; index < value.length; index += 1) {
    if (value[index] !== '\\' || index === value.length - 1) {
      result += value[index];
      continue;
    }
    index += 1;
    result += value[index] === 'n' ? '\n' : value[index];
  }
  return result;
};

const mermaidEscape = (value) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('\n', '&#10;');

const mermaidUnescape = (value) =>
  value
    .replaceAll('&#10;', '\n')
    .replaceAll('&quot;', '"')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');

const edgeKey = ({ from, to }) => `${from}\0${to}`;

export const buildRepositoryTopology = ({ map, workspaces, discovered }) => {
  const sortedWorkspaces = [...workspaces].sort((left, right) => left.id.localeCompare(right.id));
  const nodes = sortedWorkspaces.map(({ id, domain, path }, index) => ({
    ref: `n${index}`,
    id,
    domain,
    path,
  }));
  const nodeById = new Map(nodes.map((node) => [node.id, node]));
  const authoredById = new Map(map.workspaces.map((workspace) => [workspace.id, workspace]));
  const domainById = new Map(map.domains.map((domain) => [domain.id, domain]));
  const discoveredByPath = new Map(discovered.map((workspace) => [workspace.path, workspace]));
  const packageNameById = new Map(
    workspaces.map((workspace) => [workspace.id, workspace.packageName]),
  );
  const edges = [];

  for (const workspace of sortedWorkspaces) {
    const from = nodeById.get(workspace.id);
    const authored = authoredById.get(workspace.id);
    const domain = domainById.get(workspace.domain);
    const live = discoveredByPath.get(workspace.path);
    for (const dependencyId of [...workspace.dependencyIds].sort()) {
      const to = nodeById.get(dependencyId);
      if (!from || !to) {
        throw new Error(`Topology contains unresolved workspace dependency "${dependencyId}".`);
      }
      const sources = [];
      if (authored?.dependsOn?.includes(dependencyId)) sources.push('declared-workspace');
      if (domain?.dependsOn?.includes(to.domain)) sources.push('declared-domain');
      const dependencyPackageName = packageNameById.get(dependencyId);
      if (dependencyPackageName && live?.localDependencyNames?.includes(dependencyPackageName)) {
        sources.push('workspace-manifest');
      }
      edges.push({
        from: from.ref,
        to: to.ref,
        sources: [...new Set(sources)].sort(),
      });
    }
  }

  return {
    kind: 'topology',
    nodes,
    edges: edges.sort((left, right) => edgeKey(left).localeCompare(edgeKey(right))),
  };
};

export const buildImpactPayload = (topology, focusRef) => {
  if (!topology.nodes.some(({ ref }) => ref === focusRef)) {
    throw new Error(`Unknown topology node "${focusRef}".`);
  }
  const dependents = new Map(topology.nodes.map(({ ref }) => [ref, []]));
  for (const edge of topology.edges) {
    dependents.get(edge.to)?.push({
      from: edge.to,
      to: edge.from,
      sources: edge.sources,
    });
  }
  for (const candidates of dependents.values()) {
    candidates.sort((left, right) => edgeKey(left).localeCompare(edgeKey(right)));
  }

  const reasons = new Map([[focusRef, { reason: 'direct', via: null }]]);
  const causalEdges = [];
  const queue = [focusRef];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const edge of dependents.get(current) ?? []) {
      if (reasons.has(edge.to)) continue;
      reasons.set(edge.to, { reason: 'dependent', via: current });
      causalEdges.push(edge);
      queue.push(edge.to);
    }
  }

  return {
    kind: 'impact',
    focus: focusRef,
    nodes: topology.nodes
      .filter(({ ref }) => reasons.has(ref))
      .map((node) => ({ ...node, ...reasons.get(node.ref) })),
    edges: causalEdges.sort((left, right) => edgeKey(left).localeCompare(edgeKey(right))),
  };
};

const renderJson = (payload) => JSON.stringify(payload);

const renderMarkdown = (payload) => {
  const lines = [payload.kind === 'impact' ? '# Repository impact' : '# Repository topology'];
  if (payload.kind === 'impact') lines.push('', `Focus: ${payload.focus}`);
  lines.push(
    '',
    payload.kind === 'impact'
      ? '## Nodes: ref | workspace | domain | path | reason | via'
      : '## Nodes: ref | workspace | domain | path',
  );
  for (const node of payload.nodes) {
    const fields = [node.ref, node.id, node.domain, node.path];
    if (payload.kind === 'impact') fields.push(node.reason, node.via ?? '');
    lines.push(`- ${fields.map(markdownEscape).join(' | ')}`);
  }
  lines.push('', '## Edges: cause/from -> affected/dependency | evidence');
  for (const edge of payload.edges) {
    lines.push(`- ${edge.from} -> ${edge.to} | ${edge.sources.join(',')}`);
  }
  return lines.join('\n');
};

const renderMermaid = (payload) => {
  const lines = ['```mermaid', `%% kind ${payload.kind}`];
  if (payload.kind === 'impact') lines.push(`%% focus ${payload.focus}`);
  lines.push('flowchart LR');
  for (const node of payload.nodes) {
    const fields = [node.id, node.domain, node.path];
    if (payload.kind === 'impact') fields.push(node.reason, node.via ?? '');
    lines.push(`  ${node.ref}["${fields.map(mermaidEscape).join('<br/>')}"]`);
  }
  for (const edge of payload.edges) {
    lines.push(`  ${edge.from} -->|${edge.sources.join(',')}| ${edge.to}`);
  }
  lines.push('```');
  return lines.join('\n');
};

export const renderTopologyContext = (payload, format) => {
  if (format === 'json') return renderJson(payload);
  if (format === 'markdown-edge-list') return renderMarkdown(payload);
  if (format === 'mermaid') return renderMermaid(payload);
  throw new Error(`Unknown topology context format "${format}".`);
};

const parseMarkdown = (text) => {
  const lines = text.split('\n');
  const kind = lines[0] === '# Repository impact' ? 'impact' : 'topology';
  const payload = { kind, nodes: [], edges: [] };
  let section = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith('Focus: ')) payload.focus = line.slice('Focus: '.length);
    else if (line.startsWith('## Nodes:')) section = 'nodes';
    else if (line.startsWith('## Edges:')) section = 'edges';
    else if (line.startsWith('- ') && section === 'nodes') {
      const fields = line.slice(2).split(' | ').map(markdownUnescape);
      const node = {
        ref: fields[0],
        id: fields[1],
        domain: fields[2],
        path: fields[3],
      };
      if (kind === 'impact') {
        node.reason = fields[4];
        node.via = fields[5] || null;
      }
      payload.nodes.push(node);
    } else if (line.startsWith('- ') && section === 'edges') {
      const [relation, sources = ''] = line.slice(2).split(' | ');
      const [from, to] = relation.split(' -> ');
      payload.edges.push({ from, to, sources: sources ? sources.split(',') : [] });
    }
  }
  return payload;
};

const parseMermaid = (text) => {
  const lines = text.split('\n');
  const kind = lines.find((line) => line.startsWith('%% kind '))?.slice(8);
  const payload = { kind, nodes: [], edges: [] };
  const focus = lines.find((line) => line.startsWith('%% focus '));
  if (focus) payload.focus = focus.slice(9);
  for (const line of lines) {
    const nodeMatch = /^  (n\d+)\["(.*)"\]$/.exec(line);
    if (nodeMatch) {
      const fields = nodeMatch[2].split('<br/>').map(mermaidUnescape);
      const node = {
        ref: nodeMatch[1],
        id: fields[0],
        domain: fields[1],
        path: fields[2],
      };
      if (kind === 'impact') {
        node.reason = fields[3];
        node.via = fields[4] || null;
      }
      payload.nodes.push(node);
      continue;
    }
    const edgeMatch = /^  (n\d+) -->\|([^|]*)\| (n\d+)$/.exec(line);
    if (edgeMatch) {
      payload.edges.push({
        from: edgeMatch[1],
        to: edgeMatch[3],
        sources: edgeMatch[2] ? edgeMatch[2].split(',') : [],
      });
    }
  }
  return payload;
};

const parseTopologyContext = (text, format) => {
  if (format === 'json') return JSON.parse(text);
  if (format === 'markdown-edge-list') return parseMarkdown(text);
  if (format === 'mermaid') return parseMermaid(text);
  throw new Error(`Unknown topology context format "${format}".`);
};

export const measureTopologyContext = (payload) => {
  const variants = {};
  for (const format of formats) {
    const text = renderTopologyContext(payload, format);
    variants[format] = {
      utf8Bytes: Buffer.byteLength(text, 'utf8'),
      estimatedTokens: estimateTextTokens(text),
      referenceTokens: countReferenceTokens(text),
      lines: text.split('\n').length,
      exactRoundTrip: stableJson(parseTopologyContext(text, format)) === stableJson(payload),
    };
  }
  const jsonTokens = variants.json.referenceTokens;
  for (const format of formats) {
    const tokens = variants[format].referenceTokens;
    variants[format].referenceTokenDeltaVsJson = tokens - jsonTokens;
    variants[format].referenceTokenReductionPercentVsJson =
      jsonTokens === 0 ? 0 : rounded(((jsonTokens - tokens) / jsonTokens) * 100);
  }
  return {
    nodes: payload.nodes.length,
    edges: payload.edges.length,
    variants,
  };
};

const aggregateMeasurements = (measurements) => ({
  samples: measurements.length,
  meanNodes: average(measurements.map(({ nodes }) => nodes)),
  meanEdges: average(measurements.map(({ edges }) => edges)),
  variants: Object.fromEntries(
    formats.map((format) => {
      const values = measurements.map(({ variants }) => variants[format]);
      const referenceTokens = values.map(({ referenceTokens: tokens }) => tokens);
      return [
        format,
        {
          meanReferenceTokens: average(referenceTokens),
          p50ReferenceTokens: percentile(referenceTokens, 0.5),
          p95ReferenceTokens: percentile(referenceTokens, 0.95),
          maximumReferenceTokens: Math.max(0, ...referenceTokens),
          meanEstimatedTokens: average(values.map(({ estimatedTokens }) => estimatedTokens)),
          meanReferenceTokenDeltaVsJson: average(
            values.map(({ referenceTokenDeltaVsJson }) => referenceTokenDeltaVsJson),
          ),
          exactRoundTrips: values.filter(({ exactRoundTrip }) => exactRoundTrip).length,
        },
      ];
    }),
  ),
});

export const runMarkdownDiagramExperiment = async (targets, options = {}) => {
  if (!Array.isArray(targets) || targets.length === 0) {
    throw new Error('At least one experiment target is required.');
  }
  const timestamp = options.timestamp ?? new Date().toISOString();
  const targetResults = [];
  const allImpactMeasurements = [];

  for (const target of targets) {
    const context = await loadRepoContext(target.root, {
      configPath: target.config,
    });
    const [graphInput, source] = await Promise.all([
      workspaceGraph(context),
      repositorySourceState(context),
    ]);
    const topology = buildRepositoryTopology(graphInput);
    const orientation = measureTopologyContext(topology);
    const impactMeasurements = topology.nodes.map(({ ref }) =>
      measureTopologyContext(buildImpactPayload(topology, ref)),
    );
    allImpactMeasurements.push(...impactMeasurements);
    targetResults.push({
      id: target.id,
      snapshotFingerprint: hashJson(
        {
          commit: source.commit,
          dirty: source.dirty,
          dirtyFingerprint: source.dirtyFingerprint,
        },
        24,
      ),
      topologyFingerprint: hashJson(topology, 24),
      topology: {
        workspaces: topology.nodes.length,
        dependencies: topology.edges.length,
      },
      orientation,
      impact: aggregateMeasurements(impactMeasurements),
    });
  }

  const effectiveOptions = {
    formats,
    orientationScope: 'complete-workspace-topology',
    impactScope: 'one-probe-per-workspace-with-transitive-dependents',
    dependencyEvidence: 'declared-workspace-declared-domain-or-workspace-manifest',
  };
  const targetManifestSha256 = hashJson(
    targetResults.map((target) => ({
      id: target.id,
      snapshotFingerprint: target.snapshotFingerprint,
      topologyFingerprint: target.topologyFingerprint,
    })),
  );
  return {
    schemaVersion: 1,
    experiment: 'markdown-diagram-context',
    timestamp,
    safety: {
      sourcePersisted: false,
      sourceIncludedInResult: false,
      targetPathsIncludedInResult: false,
      workspaceIdentifiersIncludedInResult: false,
    },
    tokenizers: {
      directional: tokenEstimator,
      reference: referenceTokenEstimator,
    },
    effectiveOptions,
    evidence: {
      targetManifestSha256,
      runFingerprint: hashJson({ targetManifestSha256, effectiveOptions }, 24),
    },
    limitations: [
      'Token volume is measured; model correctness, latency, and re-fetch behavior are not.',
      'Round-trip checks prove structural serialization fidelity, not model comprehension.',
      'Target IDs are caller supplied and should be opaque for private repositories.',
    ],
    totals: {
      targets: targetResults.length,
      workspaces: targetResults.reduce((total, target) => total + target.topology.workspaces, 0),
      dependencies: targetResults.reduce(
        (total, target) => total + target.topology.dependencies,
        0,
      ),
      impact: aggregateMeasurements(allImpactMeasurements),
    },
    targets: targetResults,
  };
};

const parseArguments = (args) => {
  const targets = [];
  let output = null;
  let pretty = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--target') {
      const value = args[index + 1];
      index += 1;
      const separator = value?.indexOf('=') ?? -1;
      if (separator < 1 || separator === value.length - 1) {
        throw new Error('--target requires <opaque-id>=<repository-root>.');
      }
      targets.push({
        id: value.slice(0, separator),
        root: value.slice(separator + 1),
      });
    } else if (argument === '--output') {
      output = args[index + 1];
      index += 1;
      if (!output) throw new Error('--output requires a file path.');
    } else if (argument === '--pretty') {
      pretty = true;
    } else {
      throw new Error(`Unknown argument "${argument}".`);
    }
  }
  return {
    targets: targets.length > 0 ? targets : [{ id: 'current', root: process.cwd() }],
    output,
    pretty,
  };
};

const main = async () => {
  const { targets, output, pretty } = parseArguments(process.argv.slice(2));
  const result = await runMarkdownDiagramExperiment(targets);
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
