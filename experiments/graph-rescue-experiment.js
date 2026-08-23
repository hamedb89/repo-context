import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  countReferenceTokens,
  referenceTokenEstimator,
} from '../packages/repo-context/src/index.js';
import { ContextAlgebra } from './context-algebra.js';

const rounded = (value) => Number(value.toFixed(4));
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
const hash = (value, length = 64) =>
  createHash('sha256')
    .update(JSON.stringify(stableValue(value)))
    .digest('hex')
    .slice(0, length);

const stopWords = new Set(['and', 'change', 'for', 'into', 'the', 'this', 'with']);

export const tokenizeGraphRescueText = (value) => [
  ...new Set(
    String(value)
      .toLowerCase()
      .match(/[a-z0-9][a-z0-9_-]*/g)
      ?.filter((term) => term.length >= 3 && !stopWords.has(term)) ?? [],
  ),
];

const lexicalScore = (artifact, queryTerms) => {
  const searchable = new Set(tokenizeGraphRescueText(`${artifact.path}\n${artifact.content}`));
  return queryTerms.reduce((score, term) => score + (searchable.has(term) ? 1 : 0), 0);
};

const lexicalOrder = (fixture) => {
  const queryTerms = tokenizeGraphRescueText(fixture.task);
  return fixture.artifacts
    .filter(({ id }) => id !== fixture.seed)
    .map((artifact) => ({
      id: artifact.id,
      score: lexicalScore(artifact, queryTerms),
    }))
    .filter(({ score }) => score > 0)
    .sort((left, right) => right.score - left.score || left.id.localeCompare(right.id))
    .map(({ id }) => id);
};

const renderArtifact = (artifact) =>
  [`## ${artifact.id}`, `Path: ${artifact.path}`, artifact.content].join('\n');

const pack = (fixture, order, options) => {
  const byId = new Map(fixture.artifacts.map((artifact) => [artifact.id, artifact]));
  const selected = [];
  let text = '';
  for (const id of [fixture.seed, ...order]) {
    if (selected.includes(id) || selected.length >= options.maximumArtifacts) continue;
    const artifact = byId.get(id);
    if (!artifact) throw new Error(`Selection references unknown artifact "${id}".`);
    const candidateText = [
      ...selected.map((selectedId) => renderArtifact(byId.get(selectedId))),
      renderArtifact(artifact),
    ].join('\n\n');
    if (countReferenceTokens(candidateText) > options.maximumTokens) continue;
    selected.push(id);
    text = candidateText;
  }
  if (selected[0] !== fixture.seed) {
    throw new Error('The token budget is too small to include the fixed seed.');
  }
  return {
    selected,
    referenceTokens: countReferenceTokens(text),
  };
};

const degreeSignature = (fixture, edges) => {
  const incoming = new Map(fixture.artifacts.map(({ id }) => [id, 0]));
  const outgoing = new Map(fixture.artifacts.map(({ id }) => [id, 0]));
  for (const edge of edges) {
    outgoing.set(edge.from, (outgoing.get(edge.from) ?? 0) + 1);
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
  }
  return {
    incoming: [...incoming.entries()].sort(([left], [right]) => left.localeCompare(right)),
    outgoing: [...outgoing.entries()].sort(([left], [right]) => left.localeCompare(right)),
  };
};

export const buildDegreeMatchedPlaceboEdges = (artifacts, edges) => {
  if (edges.length < 2) {
    throw new Error('A degree-matched placebo graph requires at least two edges.');
  }
  const artifactIds = new Set(artifacts.map(({ id }) => id));
  const sortedEdges = [...edges].sort(
    (left, right) =>
      left.from.localeCompare(right.from) ||
      left.relation.localeCompare(right.relation) ||
      left.to.localeCompare(right.to),
  );
  const originalKeys = new Set(
    sortedEdges.map(({ from, relation, to }) => `${from}\0${relation}\0${to}`),
  );
  const targets = sortedEdges.map(({ to }) => to);
  let best = null;
  for (let shift = 1; shift < targets.length; shift += 1) {
    const candidate = sortedEdges.map((edge, index) => ({
      from: edge.from,
      relation: edge.relation,
      to: targets[(index + shift) % targets.length],
    }));
    const keys = candidate.map(({ from, relation, to }) => `${from}\0${relation}\0${to}`);
    if (
      candidate.some(
        ({ from, to }) => from === to || !artifactIds.has(from) || !artifactIds.has(to),
      ) ||
      new Set(keys).size !== keys.length
    ) {
      continue;
    }
    const overlap = keys.filter((key) => originalKeys.has(key)).length;
    if (!best || overlap < best.overlap) best = { edges: candidate, overlap };
    if (overlap === 0) break;
  }
  if (!best || best.overlap === edges.length) {
    throw new Error('Unable to construct a distinct degree-matched placebo graph.');
  }
  return best.edges;
};

export const buildWorkspaceGraphRescueFixture = (graphInput, options) => {
  const required = new Set(options.requiredWorkspaceIds);
  const workspaceIds = new Set(graphInput.workspaces.map(({ id }) => id));
  if (!workspaceIds.has(options.seedWorkspaceId)) {
    throw new Error(`Unknown seed workspace "${options.seedWorkspaceId}".`);
  }
  for (const id of required) {
    if (!workspaceIds.has(id)) throw new Error(`Unknown required workspace "${id}".`);
  }
  const domainById = new Map(graphInput.map.domains.map((domain) => [domain.id, domain]));
  const lexicalEvidence = options.lexicalEvidenceByWorkspaceId ?? {};
  const artifacts = graphInput.workspaces.map((workspace) => ({
    id: workspace.id,
    path: workspace.path,
    required: required.has(workspace.id),
    content: [
      workspace.id,
      workspace.domain,
      workspace.packageName ?? '',
      domainById.get(workspace.domain)?.description ?? '',
      ...(lexicalEvidence[workspace.id] ?? []),
    ].join(' '),
  }));
  const edges = graphInput.workspaces.flatMap((workspace) =>
    workspace.dependencyIds
      .filter((dependencyId) => workspaceIds.has(dependencyId))
      .map((dependencyId) => ({
        from: workspace.id,
        relation: 'depends_on',
        to: dependencyId,
        evidence: [
          workspace.id,
          dependencyId,
          ...(workspace.dependencyEvidenceById?.[dependencyId] ?? ['declared']),
        ].join(':'),
      })),
  );
  return {
    version: 1,
    id: options.id,
    task: options.task,
    seed: options.seedWorkspaceId,
    artifacts,
    edges,
    placeboEdges: buildDegreeMatchedPlaceboEdges(artifacts, edges),
  };
};

const artifactId = (entityKey) => entityKey.replace(/^Artifact:/, '');

export const buildGraphRescueProgram = (relationTypes, maximumDepth) => ({
  version: 1,
  bindings: [
    {
      name: 'seed',
      op: 'entities',
      type: 'Artifact',
      where: { seed: true },
    },
    {
      name: 'closure',
      op: 'closure',
      from: 'seed',
      relation: 'connects',
      direction: 'out',
      depth: maximumDepth,
      derivedType: 'reachable_from_seed',
    },
    {
      name: 'typed_edges',
      op: 'induced',
      entities: 'closure',
      relations: relationTypes,
    },
    {
      name: 'compiled_context',
      op: 'union',
      inputs: ['closure', 'typed_edges'],
    },
  ],
  emit: 'compiled_context',
  renderAs: 'context',
});

const compileGraphArm = (fixture, edges, maximumDepth, origin) => {
  const relationTypes = [
    ...new Set([
      ...fixture.edges.map(({ relation }) => relation),
      ...fixture.placeboEdges.map(({ relation }) => relation),
    ]),
  ].sort();
  const algebra = new ContextAlgebra()
    .defineEntityType('Artifact', {
      requiredAttributes: ['path', 'required', 'seed'],
    })
    .defineRelationType('connects', {
      from: ['Artifact'],
      to: ['Artifact'],
    })
    .defineRelationType('reachable_from_seed', {
      from: ['Artifact'],
      to: ['Artifact'],
      renderers: ['context'],
    });
  for (const relationType of relationTypes) {
    algebra.defineRelationType(relationType, {
      from: ['Artifact'],
      to: ['Artifact'],
      renderers: ['context'],
    });
  }
  for (const artifact of [...fixture.artifacts].sort((left, right) =>
    left.id.localeCompare(right.id),
  )) {
    algebra.addEntity(
      'Artifact',
      artifact.id,
      {
        path: artifact.path,
        required: artifact.required,
        seed: artifact.id === fixture.seed,
      },
      {
        evidence: {
          kind: 'synthetic-artifact',
          source: artifact.path,
        },
      },
    );
  }
  const sortedEdges = [...edges].sort(
    (left, right) =>
      left.from.localeCompare(right.from) ||
      left.relation.localeCompare(right.relation) ||
      left.to.localeCompare(right.to),
  );
  for (const [index, edge] of sortedEdges.entries()) {
    const evidence =
      origin === 'static-analysis'
        ? { kind: 'source-span', source: edge.evidence }
        : {
            kind: 'placebo-control',
            source: `degree-matched-edge-${index + 1}`,
          };
    const from = `Artifact:${edge.from}`;
    const to = `Artifact:${edge.to}`;
    algebra.addRelation(edge.relation, from, to, { origin }, { evidence });
    algebra.addRelation(
      'connects',
      from,
      to,
      {
        kind: edge.relation,
        origin,
      },
      { evidence },
    );
  }

  const graph = algebra.validate();
  const program = buildGraphRescueProgram(relationTypes, maximumDepth);
  const { result } = algebra.evaluate(program);
  const projected = algebra.project(result);
  const derivedRelations = projected.relations.filter(({ derived }) => derived);
  const evidenceBackedFacts = [...projected.entities, ...projected.relations].filter(
    ({ evidence }) => evidence.length > 0,
  ).length;
  return {
    order: [...result.entityKeys].map(artifactId),
    program,
    compilation: {
      origin,
      factGraphFingerprint: graph.fingerprint,
      viewFingerprint: projected.fingerprint,
      selectedArtifactIds: [...result.entityKeys].map(artifactId),
      emittedFacts: projected.factIds.length,
      evidenceBackedFacts,
      typedRelations: projected.relations.filter(({ derived }) => !derived).length,
      derivedRelations: derivedRelations.length,
      proofPaths: derivedRelations
        .map((relation) => ({
          from: artifactId(relation.from),
          to: artifactId(relation.to),
          depth: relation.attributes.depth,
          steps: relation.proof.length,
        }))
        .sort((left, right) => left.depth - right.depth || left.to.localeCompare(right.to)),
    },
  };
};

const validateFixture = (fixture) => {
  if (fixture.version !== 1 || !fixture.id || !fixture.task || !fixture.seed) {
    throw new Error('Graph rescue fixture requires version 1, id, task, and seed.');
  }
  if (!Array.isArray(fixture.artifacts) || fixture.artifacts.length === 0) {
    throw new Error('Graph rescue fixture requires artifacts.');
  }
  const ids = new Set(fixture.artifacts.map(({ id }) => id));
  if (ids.size !== fixture.artifacts.length || !ids.has(fixture.seed)) {
    throw new Error('Artifact IDs must be unique and include the fixed seed.');
  }
  for (const edge of fixture.edges ?? []) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      throw new Error(`True edge "${edge.from}" -> "${edge.to}" has an unknown endpoint.`);
    }
    if (!edge.relation || !edge.evidence) {
      throw new Error('Every true edge requires a type and deterministic evidence.');
    }
  }
  for (const edge of fixture.placeboEdges ?? []) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) {
      throw new Error(`Placebo edge "${edge.from}" -> "${edge.to}" has an unknown endpoint.`);
    }
  }
  if (
    JSON.stringify(degreeSignature(fixture, fixture.edges)) !==
    JSON.stringify(degreeSignature(fixture, fixture.placeboEdges))
  ) {
    throw new Error('The placebo graph must preserve every node degree.');
  }
};

const appendLexicalFallback = (primary, lexical) => [
  ...primary,
  ...lexical.filter((id) => !primary.includes(id)),
];

const measureArm = (fixture, order, options) => {
  const packed = pack(fixture, order, options);
  const required = new Set(
    fixture.artifacts.filter(({ required }) => required).map(({ id }) => id),
  );
  const requiredNonSeed = new Set([...required].filter((id) => id !== fixture.seed));
  const selectedRequired = packed.selected.filter((id) => required.has(id)).length;
  const selectedRequiredNonSeed = packed.selected.filter((id) => requiredNonSeed.has(id)).length;
  return {
    selectedArtifactIds: packed.selected,
    referenceTokens: packed.referenceTokens,
    requiredRecall: required.size === 0 ? 1 : rounded(selectedRequired / required.size),
    nonSeedRequiredRecall:
      requiredNonSeed.size === 0 ? 1 : rounded(selectedRequiredNonSeed / requiredNonSeed.size),
    precision:
      packed.selected.length === 0 ? 0 : rounded(selectedRequired / packed.selected.length),
    complete: selectedRequired === required.size,
  };
};

export const defaultGraphRescueFixture = {
  version: 1,
  id: 'late-cancellation',
  task: 'Change late cancellation so the first eligible member receives an alert.',
  seed: 'cancel-booking',
  artifacts: [
    {
      id: 'cancel-booking',
      path: 'src/booking/cancel-booking.js',
      required: true,
      content: 'Handles late cancellation and publishes the domain outcome.',
    },
    {
      id: 'booking-cancelled',
      path: 'src/events/booking-cancelled.js',
      required: true,
      content: 'Defines the immutable booking termination event.',
    },
    {
      id: 'promote-candidate',
      path: 'src/queue/promote-next-candidate.js',
      required: true,
      content: 'Selects the next qualified queue entry and dispatches a notice.',
    },
    {
      id: 'refund-payment',
      path: 'src/payments/refund-payment.js',
      required: true,
      content: 'Uses the booking key to guarantee at-most-once reimbursement.',
    },
    {
      id: 'release-capacity',
      path: 'src/capacity/release-seat.js',
      required: true,
      content: 'Restores exactly one reserved slot to the activity.',
    },
    {
      id: 'ui-copy',
      path: 'src/ui/late-cancellation-alert.js',
      required: false,
      content: 'Late cancellation alert copy for the first eligible member.',
    },
    {
      id: 'support-faq',
      path: 'docs/late-cancellation-faq.md',
      required: false,
      content: 'Explains when an eligible member receives a late cancellation alert.',
    },
    {
      id: 'analytics-event',
      path: 'src/analytics/cancellation-alert.js',
      required: false,
      content: 'Counts each late cancellation alert received by an eligible member.',
    },
    {
      id: 'policy-copy',
      path: 'src/policy/cancellation-policy.js',
      required: false,
      content: 'Policy text for late cancellation and eligible member alerts.',
    },
  ],
  edges: [
    {
      from: 'cancel-booking',
      relation: 'calls',
      to: 'refund-payment',
      evidence: 'cancel-booking.js#refundPayment',
    },
    {
      from: 'cancel-booking',
      relation: 'emits',
      to: 'booking-cancelled',
      evidence: 'cancel-booking.js#BookingCancelled',
    },
    {
      from: 'cancel-booking',
      relation: 'writes',
      to: 'release-capacity',
      evidence: 'cancel-booking.js#releaseSeat',
    },
    {
      from: 'booking-cancelled',
      relation: 'triggers',
      to: 'promote-candidate',
      evidence: 'promote-next-candidate.js#BookingCancelled',
    },
    {
      from: 'ui-copy',
      relation: 'related',
      to: 'support-faq',
      evidence: 'late-cancellation-alert.js#faqLink',
    },
    {
      from: 'support-faq',
      relation: 'related',
      to: 'analytics-event',
      evidence: 'late-cancellation-faq.md#analytics',
    },
    {
      from: 'analytics-event',
      relation: 'related',
      to: 'policy-copy',
      evidence: 'cancellation-alert.js#policy',
    },
    {
      from: 'policy-copy',
      relation: 'related',
      to: 'ui-copy',
      evidence: 'cancellation-policy.js#uiCopy',
    },
  ],
  placeboEdges: [
    { from: 'cancel-booking', relation: 'calls', to: 'support-faq' },
    { from: 'cancel-booking', relation: 'emits', to: 'analytics-event' },
    { from: 'cancel-booking', relation: 'writes', to: 'policy-copy' },
    { from: 'booking-cancelled', relation: 'triggers', to: 'ui-copy' },
    { from: 'ui-copy', relation: 'related', to: 'booking-cancelled' },
    { from: 'support-faq', relation: 'related', to: 'refund-payment' },
    { from: 'analytics-event', relation: 'related', to: 'release-capacity' },
    { from: 'policy-copy', relation: 'related', to: 'promote-candidate' },
  ],
};

export const runGraphRescueExperiment = (fixture = defaultGraphRescueFixture, options = {}) => {
  validateFixture(fixture);
  const effectiveOptions = {
    maximumTokens: options.maximumTokens ?? 800,
    maximumArtifacts: options.maximumArtifacts ?? 5,
    maximumDepth: options.maximumDepth ?? 2,
  };
  const lexical = lexicalOrder(fixture);
  const typedCompilation = compileGraphArm(
    fixture,
    fixture.edges,
    effectiveOptions.maximumDepth,
    'static-analysis',
  );
  const placeboCompilation = compileGraphArm(
    fixture,
    fixture.placeboEdges,
    effectiveOptions.maximumDepth,
    'degree-matched-placebo',
  );
  const typed = appendLexicalFallback(
    typedCompilation.order.filter((id) => id !== fixture.seed),
    lexical,
  );
  const placebo = appendLexicalFallback(
    placeboCompilation.order.filter((id) => id !== fixture.seed),
    lexical,
  );
  const arms = {
    lexical: measureArm(fixture, lexical, effectiveOptions),
    typedClosure: measureArm(fixture, typed, effectiveOptions),
    shuffledClosure: measureArm(fixture, placebo, effectiveOptions),
  };
  const survived =
    arms.typedClosure.nonSeedRequiredRecall > arms.lexical.nonSeedRequiredRecall &&
    arms.typedClosure.nonSeedRequiredRecall > arms.shuffledClosure.nonSeedRequiredRecall;

  return {
    schemaVersion: 1,
    experiment: 'graph-rescue-isolated',
    fixture: {
      id: fixture.id,
      fingerprint: hash(fixture, 24),
      artifacts: fixture.artifacts.length,
      requiredArtifacts: fixture.artifacts.filter(({ required }) => required).length,
      trueEdges: fixture.edges.length,
      placeboEdges: fixture.placeboEdges.length,
      degreesMatched: true,
    },
    tokenizers: {
      reference: referenceTokenEstimator,
    },
    effectiveOptions,
    dsl: {
      engine: 'typed-context-algebra-v1',
      program: typedCompilation.program,
      programFingerprint: hash(typedCompilation.program, 24),
      sameProgramForRealAndPlaceboGraphs:
        hash(typedCompilation.program) === hash(placeboCompilation.program),
    },
    compilations: {
      typedClosure: typedCompilation.compilation,
      shuffledClosure: placeboCompilation.compilation,
    },
    arms,
    outcome: survived ? 'survived-isolated-fixture' : 'falsified',
    limitations: [
      'This synthetic fixture tests mechanism capability, not performance on real repositories.',
      'The seed is fixed, so query-to-seed resolution is intentionally out of scope.',
      'No model is called; the experiment measures required-context selection only.',
    ],
  };
};

const parseArguments = (args) => {
  let output = null;
  let pretty = false;
  let maximumTokens;
  let maximumArtifacts;
  let maximumDepth;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--output') {
      output = args[++index];
      if (!output) throw new Error('--output requires a file path.');
    } else if (argument === '--budget') {
      maximumTokens = Number(args[++index]);
    } else if (argument === '--maximum-artifacts') {
      maximumArtifacts = Number(args[++index]);
    } else if (argument === '--depth') {
      maximumDepth = Number(args[++index]);
    } else if (argument === '--pretty') {
      pretty = true;
    } else {
      throw new Error(`Unknown argument "${argument}".`);
    }
  }
  for (const [name, value] of Object.entries({
    '--budget': maximumTokens,
    '--maximum-artifacts': maximumArtifacts,
    '--depth': maximumDepth,
  })) {
    if (value !== undefined && (!Number.isInteger(value) || value < 1)) {
      throw new Error(`${name} requires a positive integer.`);
    }
  }
  return {
    output,
    pretty,
    options: { maximumTokens, maximumArtifacts, maximumDepth },
  };
};

const main = async () => {
  const { output, pretty, options } = parseArguments(process.argv.slice(2));
  const result = runGraphRescueExperiment(defaultGraphRescueFixture, options);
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
