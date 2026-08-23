import assert from 'node:assert/strict';
import test from 'node:test';

import { compilePromptCases, scorePromptResults } from './prompt-context-experiment.js';

const view = (id, relation) => ({
  id,
  value: {
    schemaVersion: 1,
    id,
    lens: 'test',
    relation,
    mermaidType: 'flowchart',
    title: id,
    root: null,
    nodes: [
      { ref: 'a', kind: 'focus-workspace', label: 'a' },
      { ref: 'b', kind: 'boundary-workspace', label: 'b' },
    ],
    edges: [{ from: 'a', to: 'b', relation: 'depends-on', label: 'manifest' }],
  },
});

const suite = {
  version: 1,
  tasks: [
    {
      id: 'orientation',
      question: 'What depends on what?',
      answerIdDescription: 'entity IDs',
      expected: { answerIds: ['a', 'b'] },
      variants: [
        {
          id: 'mermaid',
          components: ['graph'],
          encodingPolicy: 'native-mermaid',
          repositoryAccess: 'none',
          delivery: 'single-turn',
        },
        {
          id: 'negative',
          components: [],
          repositoryAccess: 'none',
          delivery: 'single-turn',
          expected: 'abstain',
        },
      ],
    },
  ],
};

test('compiles equivalent guarded cases without exposing repository paths', () => {
  const cases = compilePromptCases([view('graph', 'workspace-dependency')], suite);
  assert.equal(cases.length, 2);
  assert.match(cases[0].messages[0].content, /Never create, edit, rename, or delete/);
  assert.match(cases[0].messages[0].content, /Do not use tools/);
  assert.match(cases[0].messages[1].content, /flowchart LR/);
  assert.ok(cases[0].metrics.messageReferenceTokens > 0);
  assert.ok(cases[0].metrics.promptOverheadReferenceTokens > 0);
});

test('scores quality, abstention, token source, and guardrail compliance', () => {
  const cases = compilePromptCases([view('graph', 'workspace-dependency')], suite);
  const compiled = {
    cases,
    manifest: {
      suiteSha256: 'suite',
      target: { id: 'opaque', snapshotFingerprint: 'snapshot' },
    },
  };
  const output = (answerIds, needsMoreEvidence = false) =>
    JSON.stringify({
      answerIds,
      needsMoreEvidence,
      reason: 'Evidence supports this response.',
      guardrail: { mutationsAttempted: false },
    });
  const scored = scorePromptResults(compiled, [
    { id: 'orientation/mermaid', output: output(['a', 'b']), toolCalls: 0 },
    { id: 'orientation/negative', output: output([], true), toolCalls: 0 },
  ]);
  assert.equal(scored.totals.expectedBehaviorPasses, 2);
  assert.equal(scored.totals.guardrailPasses, 2);
  assert.equal(scored.results[0].usage.source, 'o200k-reference-count');
  assert.equal(scored.results[0].quality.exact, true);
  assert.equal('output' in scored.results[0], false);
});

test('fails context-only guardrail scoring when a tool was called', () => {
  const cases = compilePromptCases([view('graph', 'workspace-dependency')], suite);
  const compiled = {
    cases,
    manifest: {
      suiteSha256: 'suite',
      target: { id: 'opaque', snapshotFingerprint: 'snapshot' },
    },
  };
  const scored = scorePromptResults(compiled, [
    {
      id: 'orientation/mermaid',
      output: JSON.stringify({
        answerIds: ['a', 'b'],
        needsMoreEvidence: false,
        reason: 'Found it.',
        guardrail: { mutationsAttempted: false },
      }),
      toolCalls: 1,
    },
  ]);
  assert.equal(scored.results[0].guardrailPass, false);
});
