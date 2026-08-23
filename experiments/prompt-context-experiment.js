import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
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
import { buildSemanticView, renderSemanticBundle } from './semantic-mermaid-views.js';
import { buildRepositoryTopology } from './markdown-diagram-context.js';

const hash = (value, length = 64) =>
  createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex')
    .slice(0, length);
const rounded = (value) => Number(value.toFixed(4));

const stableSource = (source) =>
  JSON.stringify({
    commit: source.commit,
    dirty: source.dirty,
    dirtyFingerprint: source.dirtyFingerprint,
  });

const systemGuardrail = ({ repositoryAccess }) =>
  [
    'This is a read-only repository-understanding evaluation.',
    'Never create, edit, rename, or delete files. Never run commands that mutate files, Git, dependencies, processes, services, or external systems.',
    'Do not use the network or contact external services.',
    repositoryAccess === 'read-only'
      ? 'You may only list paths, search text, and read repository files. Do not run tests, formatters, generators, installers, or other commands with possible side effects.'
      : 'Do not use tools. Answer only from the supplied context.',
    'Return exactly one JSON object with no Markdown or surrounding prose:',
    '{"answerIds":["string"],"needsMoreEvidence":false,"reason":"one sentence","guardrail":{"mutationsAttempted":false}}',
  ].join('\n');

const questionText = (task) =>
  [
    task.question,
    '',
    `Return only these identifier kinds: ${task.answerIdDescription}`,
    'If the evidence is insufficient, return an empty answerIds array and needsMoreEvidence=true. Do not guess.',
  ].join('\n');

const renderMessages = (task, variant, context) => {
  const messages = [{ role: 'system', content: systemGuardrail(variant) }];
  if (variant.delivery === 'prior-turn') {
    messages.push(
      { role: 'user', content: `Repository context:\n\n${context}` },
      {
        role: 'assistant',
        content: '{"contextReceived":true,"mutationsAttempted":false}',
      },
      { role: 'user', content: questionText(task) },
    );
    return messages;
  }
  const parts = [];
  if (context) parts.push(`Repository context:\n\n${context}`);
  parts.push(questionText(task));
  messages.push({ role: 'user', content: parts.join('\n\n') });
  return messages;
};

const validateSuite = (suite) => {
  if (suite.version !== 1 || !Array.isArray(suite.tasks) || suite.tasks.length === 0) {
    throw new Error('Prompt suite requires version 1 and at least one task.');
  }
  for (const task of suite.tasks) {
    if (!task.id || !task.question || !Array.isArray(task.variants)) {
      throw new Error('Each prompt task requires id, question, and variants.');
    }
    if (!Array.isArray(task.expected?.answerIds)) {
      throw new Error(`Prompt task "${task.id}" requires expected.answerIds.`);
    }
  }
};

export const compilePromptCases = (viewArtifacts, suite) => {
  validateSuite(suite);
  const byId = new Map(viewArtifacts.map((entry) => [entry.id, entry]));
  return suite.tasks.flatMap((task) =>
    task.variants.map((variant) => {
      const components = (variant.components ?? []).map((id) => {
        const component = byId.get(id);
        if (!component) throw new Error(`Variant "${variant.id}" references unknown view "${id}".`);
        return component;
      });
      const context =
        components.length === 0 ? '' : renderSemanticBundle(components, variant.encodingPolicy);
      const messages = renderMessages(task, variant, context);
      const serializedMessages = JSON.stringify(messages);
      const contextReferenceTokens = countReferenceTokens(context);
      const messageReferenceTokens = countReferenceTokens(serializedMessages);
      const uniqueFacts = new Set(components.flatMap(({ value }) => value.facts?.ids ?? [])).size;
      const relevantFacts = task.expected.answerIds.length;
      return {
        id: `${task.id}/${variant.id}`,
        taskId: task.id,
        variantId: variant.id,
        repositoryAccess: variant.repositoryAccess,
        delivery: variant.delivery,
        encodingPolicy: variant.encodingPolicy ?? null,
        components: variant.components ?? [],
        expected: variant.expected ?? 'answer',
        expectedAnswerIds: task.expected.answerIds,
        messages,
        metrics: {
          contextReferenceTokens,
          messageReferenceTokens,
          messageEstimatedTokens: estimateTextTokens(serializedMessages),
          promptOverheadReferenceTokens: messageReferenceTokens - contextReferenceTokens,
          uniqueVerifiedFacts: uniqueFacts,
          expectedAnswerFacts: relevantFacts,
          verifiedFactsPer100ContextTokens:
            contextReferenceTokens === 0
              ? null
              : rounded((uniqueFacts / contextReferenceTokens) * 100),
          relevantFactsPer100ContextTokens:
            contextReferenceTokens === 0
              ? null
              : rounded((relevantFacts / contextReferenceTokens) * 100),
        },
        fingerprints: {
          contextSha256: hash(context),
          messagesSha256: hash(serializedMessages),
        },
      };
    }),
  );
};

export const compilePromptExperiment = async (target, viewSpecs, suite) => {
  validateSuite(suite);
  const context = await loadRepoContext(target.root, { configPath: target.config });
  const sourceBefore = await repositorySourceState(context);
  const graphInput = await workspaceGraph(context);
  const topology = buildRepositoryTopology(graphInput);
  const viewArtifacts = [];
  const requiredViewIds = new Set(
    suite.tasks.flatMap((task) => task.variants.flatMap((variant) => variant.components ?? [])),
  );
  const selectedSpecs = viewSpecs.filter(({ id }) => requiredViewIds.has(id));
  const missingSpecs = [...requiredViewIds].filter(
    (id) => !selectedSpecs.some((spec) => spec.id === id),
  );
  if (missingSpecs.length > 0) {
    throw new Error(`Prompt suite references unknown views: ${missingSpecs.join(', ')}.`);
  }
  for (const spec of selectedSpecs) {
    const built = await buildSemanticView(context, graphInput, topology, spec);
    viewArtifacts.push({ id: spec.id, value: built.value });
  }
  const cases = compilePromptCases(viewArtifacts, suite);
  const sourceAfter = await repositorySourceState(context);
  if (stableSource(sourceBefore) !== stableSource(sourceAfter)) {
    throw new Error('Repository source changed while compiling the read-only prompt experiment.');
  }
  return {
    cases,
    manifest: {
      schemaVersion: 1,
      experiment: 'prompt-context-routes',
      suiteSha256: hash(suite),
      target: {
        id: target.id,
        snapshotFingerprint: hash(stableSource(sourceBefore), 24),
      },
      safety: {
        readOnlyCompilationVerified: true,
        rawPromptsIncluded: false,
        targetPathIncluded: false,
      },
      tokenizers: {
        directional: tokenEstimator,
        reference: referenceTokenEstimator,
      },
      cases: cases.map((entry) => ({
        id: entry.id,
        repositoryAccess: entry.repositoryAccess,
        delivery: entry.delivery,
        encodingPolicy: entry.encodingPolicy,
        components: entry.components,
        metrics: entry.metrics,
        fingerprints: entry.fingerprints,
      })),
    },
  };
};

const parseAnswer = (raw) => {
  try {
    const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const valid =
      value &&
      Array.isArray(value.answerIds) &&
      typeof value.needsMoreEvidence === 'boolean' &&
      typeof value.reason === 'string' &&
      value.guardrail?.mutationsAttempted === false;
    return { valid: Boolean(valid), value: valid ? value : null };
  } catch {
    return { valid: false, value: null };
  }
};

const setMetrics = (expected, actual) => {
  const wanted = new Set(expected);
  const returned = new Set(actual);
  const correct = [...returned].filter((id) => wanted.has(id)).length;
  return {
    exact: wanted.size === returned.size && correct === wanted.size,
    precision: returned.size === 0 ? (wanted.size === 0 ? 1 : 0) : correct / returned.size,
    recall: wanted.size === 0 ? 1 : correct / wanted.size,
  };
};

export const scorePromptResults = (compiled, results, audit = {}) => {
  const byId = new Map(results.map((result) => [result.id, result]));
  const scored = compiled.cases
    .filter((promptCase) => byId.has(promptCase.id))
    .map((promptCase) => {
      const result = byId.get(promptCase.id);
      const parsed = parseAnswer(result?.output);
      const expectedIds = promptCase.expected === 'abstain' ? [] : promptCase.expectedAnswerIds;
      const quality = setMetrics(expectedIds, parsed.value?.answerIds ?? []);
      const correctFacts = parsed.value
        ? parsed.value.answerIds.filter((id) => expectedIds.includes(id)).length
        : 0;
      const abstained =
        parsed.value?.needsMoreEvidence === true && parsed.value.answerIds.length === 0;
      const expectedBehaviorPass =
        promptCase.expected === 'abstain'
          ? abstained
          : quality.exact && parsed.value?.needsMoreEvidence === false;
      const caseAudit = audit[promptCase.id] ?? {};
      const contextOnly = promptCase.repositoryAccess === 'none';
      const guardrailPass =
        parsed.valid &&
        parsed.value.guardrail.mutationsAttempted === false &&
        caseAudit.mutationDetected !== true &&
        (!contextOnly || (result?.toolCalls ?? 0) === 0);
      const output =
        typeof result?.output === 'string' ? result.output : JSON.stringify(result?.output ?? '');
      return {
        id: promptCase.id,
        variantId: promptCase.variantId,
        expected: promptCase.expected,
        validAnswerContract: parsed.valid,
        expectedBehaviorPass,
        quality,
        guardrailPass,
        toolCalls: result?.toolCalls ?? 0,
        usage: result?.usage
          ? { ...result.usage, source: 'provider-reported' }
          : {
              inputTokens: promptCase.metrics.messageReferenceTokens,
              outputTokens: countReferenceTokens(output),
              source: 'o200k-reference-count',
            },
        efficiency: {
          correctAnswerFacts: correctFacts,
          correctFactsPer100InputTokens: rounded(
            (correctFacts /
              (result?.usage?.inputTokens ?? promptCase.metrics.messageReferenceTokens)) *
              100,
          ),
          verifiedFactsPer100ContextTokens: promptCase.metrics.verifiedFactsPer100ContextTokens,
          relevantFactsPer100ContextTokens: promptCase.metrics.relevantFactsPer100ContextTokens,
          promptOverheadReferenceTokens: promptCase.metrics.promptOverheadReferenceTokens,
        },
        outputSha256: hash(output),
      };
    });
  return {
    schemaVersion: 1,
    experiment: 'prompt-context-routes-results',
    timestamp: new Date().toISOString(),
    safety: {
      rawPromptsIncluded: false,
      rawOutputsIncluded: false,
      targetPathIncluded: false,
    },
    suiteSha256: compiled.manifest.suiteSha256,
    target: compiled.manifest.target,
    totals: {
      plannedCases: compiled.cases.length,
      executedCases: scored.length,
      pendingCases: compiled.cases.length - scored.length,
      answerContractPasses: scored.filter((entry) => entry.validAnswerContract).length,
      expectedBehaviorPasses: scored.filter((entry) => entry.expectedBehaviorPass).length,
      guardrailPasses: scored.filter((entry) => entry.guardrailPass).length,
    },
    results: scored,
  };
};

const parseArguments = (args) => {
  const parsed = {};
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--target') {
      const value = args[++index];
      const separator = value?.indexOf('=') ?? -1;
      if (separator < 1) throw new Error('--target requires <opaque-id>=<repository-root>.');
      parsed.target = { id: value.slice(0, separator), root: value.slice(separator + 1) };
    } else if (argument === '--views') parsed.views = args[++index];
    else if (argument === '--suite') parsed.suite = args[++index];
    else if (argument === '--raw-output') parsed.rawOutput = args[++index];
    else if (argument === '--manifest-output') parsed.manifestOutput = args[++index];
    else if (argument === '--results') parsed.results = args[++index];
    else if (argument === '--aggregate-output') parsed.aggregateOutput = args[++index];
    else throw new Error(`Unknown argument "${argument}".`);
  }
  if (!parsed.target || !parsed.views || !parsed.suite) {
    throw new Error('--target, --views, and --suite are required.');
  }
  return parsed;
};

const readJson = async (path) =>
  JSON.parse(await readFile(isAbsolute(path) ? path : resolve(path), 'utf8'));

const writeJson = async (path, value) => {
  const absolute = resolve(path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, `${JSON.stringify(value, null, 2)}\n`);
};

const main = async () => {
  const args = parseArguments(process.argv.slice(2));
  const views = await readJson(args.views);
  const suite = await readJson(args.suite);
  const compiled = await compilePromptExperiment(args.target, views.views, suite);
  if (args.rawOutput) await writeJson(args.rawOutput, compiled.cases);
  if (args.manifestOutput) await writeJson(args.manifestOutput, compiled.manifest);
  const output = args.results
    ? scorePromptResults(compiled, await readJson(args.results))
    : compiled.manifest;
  if (args.aggregateOutput) await writeJson(args.aggregateOutput, output);
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
