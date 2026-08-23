import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

import {
  codexGuardThresholds,
  formatCodexGuard,
  readCurrentCodexGuard,
} from '../packages/repo-context/src/index.js';
import { runCli } from '../packages/repo-context/src/cli.js';

const threadId = '019fb329-b73e-7001-b4ae-e1cdaf621966';

const row = (type, payload, timestamp = '2026-07-30T13:00:00.000Z') => ({
  timestamp,
  type,
  payload,
});

const userPrompt = (text, timestamp) =>
  row(
    'response_item',
    {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text }],
    },
    timestamp,
  );

const writeSession = async (codexHome, filename, rows) => {
  const directory = resolve(codexHome, 'sessions/2026/07/30');
  await mkdir(directory, { recursive: true });
  await writeFile(
    resolve(directory, filename),
    `${rows.map((entry) => JSON.stringify(entry)).join('\n')}\n`,
  );
};

const criticalFixture = async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'repo-context-codex-guard-'));
  const codexHome = resolve(root, '.codex');
  const guardianId = '019fb330-guard-7001-b4ae-e1cdaf621966';
  await writeSession(codexHome, `rollout-2026-07-30T15-14-43-${threadId}.jsonl`, [
    row('session_meta', {
      id: threadId,
      session_id: threadId,
      thread_source: 'user',
      source: 'vscode',
    }),
    ...Array.from({ length: 41 }, () => row('event_msg', { type: 'task_started' })),
    ...Array.from({ length: 301 }, () => row('response_item', { type: 'custom_tool_call' })),
    ...Array.from({ length: 3 }, () => row('response_item', { type: 'context_compaction' })),
    ...Array.from({ length: 4 }, () =>
      row('response_item', {
        type: 'custom_tool_call_output',
        output: 'x'.repeat(25_000),
      }),
    ),
    ...Array.from({ length: 8 }, (_, index) =>
      userPrompt('next', `2026-07-30T13:00:${String(index).padStart(2, '0')}.000Z`),
    ),
    userPrompt(`<appshot>${'large plan '.repeat(900)}</appshot>`, '2026-07-30T13:01:00.000Z'),
    row('event_msg', {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 54_000_000,
          cached_input_tokens: 50_000_000,
          output_tokens: 1_000_000,
          reasoning_output_tokens: 200_000,
          total_tokens: 55_000_000,
        },
      },
    }),
  ]);
  await writeSession(codexHome, `rollout-2026-07-30T15-20-00-${guardianId}.jsonl`, [
    row('session_meta', {
      id: guardianId,
      session_id: threadId,
      parent_thread_id: threadId,
      thread_source: 'subagent',
      source: { subagent: { other: 'guardian' } },
    }),
    ...Array.from({ length: 80 }, () => row('event_msg', { type: 'task_started' })),
    row('event_msg', {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 4_900_000,
          cached_input_tokens: 4_000_000,
          output_tokens: 100_000,
          reasoning_output_tokens: 10_000,
          total_tokens: 5_000_000,
        },
      },
    }),
  ]);
  return { root, codexHome };
};

test('guards a critical current Codex task including approval review', async (t) => {
  const fixture = await criticalFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));

  const result = await readCurrentCodexGuard({
    threadId,
    codexHome: fixture.codexHome,
  });

  assert.equal(result.status, 'critical');
  assert.equal(result.recommendation, 'checkpoint_and_restart');
  assert.equal(result.usage.rawTokens, 60_000_000);
  assert.equal(result.usage.cachedInputPercent, 91.7);
  assert.deepEqual(
    {
      sessions: result.activity.sessions,
      userTurns: result.activity.userTurns,
      reviewTurns: result.activity.reviewTurns,
      toolCalls: result.activity.toolCalls,
      shortContinuations: result.activity.shortContinuations,
      largePrompts: result.activity.largePrompts,
      ambientUiPrompts: result.activity.ambientUiPrompts,
      contextCompactions: result.activity.contextCompactions,
      largeToolOutputs: result.activity.largeToolOutputs,
    },
    {
      sessions: 2,
      userTurns: 41,
      reviewTurns: 80,
      toolCalls: 301,
      shortContinuations: 8,
      largePrompts: 1,
      ambientUiPrompts: 1,
      contextCompactions: 3,
      largeToolOutputs: 4,
    },
  );
  assert.deepEqual(
    new Set(result.signals.map(({ code }) => code)),
    new Set([
      'high_raw_tokens',
      'cached_context_replay',
      'long_thread',
      'tool_churn',
      'repeated_continuations',
      'large_prompt',
      'ambient_ui_context',
      'context_compaction',
      'approval_churn',
      'large_tool_output',
    ]),
  );
  assert.match(formatCodexGuard(result), /Codex context guard: CRITICAL/);
  assert.match(result.prompting.join('\n'), /start a fresh task/);
  assert.equal(JSON.stringify(result).includes('<appshot>'), false);
});

test('allows every Codex guard signal threshold to be raised', async (t) => {
  const fixture = await criticalFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const raised = Object.fromEntries(
    Object.keys(codexGuardThresholds.warning).map((name) => [name, Number.MAX_SAFE_INTEGER]),
  );

  const result = await readCurrentCodexGuard({
    threadId,
    codexHome: fixture.codexHome,
    warningThresholds: raised,
    criticalThresholds: raised,
  });

  assert.equal(result.status, 'ok');
  assert.deepEqual(result.signals, []);
  assert.deepEqual(result.thresholds.warning, raised);
  assert.deepEqual(result.thresholds.critical, raised);
});

test('emits the current guard as compact MCP JSON', async (t) => {
  const fixture = await criticalFixture();
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const output = [];
  const errors = [];

  const exitCode = await runCli(
    [
      '--root',
      fixture.root,
      'codex',
      'guard',
      '--current',
      '--codex-home',
      fixture.codexHome,
      '--mcp',
    ],
    {
      stdout: { write: (value) => output.push(value) },
      stderr: { write: (value) => errors.push(value) },
    },
    {
      environment: { CODEX_THREAD_ID: threadId },
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(errors.length, 0);
  const serialized = output.join('');
  assert.equal(serialized.includes('\n  '), false);
  const receipt = JSON.parse(serialized);
  assert.equal(receipt.command, 'codex guard');
  assert.equal(receipt.data.status, 'critical');
  assert.equal(receipt.data.activity.sessions, 2);
});

test('keeps a bounded current task green', async (t) => {
  const root = await mkdtemp(resolve(tmpdir(), 'repo-context-guard-ok-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const codexHome = resolve(root, '.codex');
  await writeSession(codexHome, `rollout-2026-07-30T15-14-43-${threadId}.jsonl`, [
    row('session_meta', {
      id: threadId,
      session_id: threadId,
      thread_source: 'user',
    }),
    row('event_msg', { type: 'task_started' }),
    userPrompt('Implement one bounded slice.', '2026-07-30T13:00:00.000Z'),
    row('response_item', { type: 'mcp_tool_call' }),
    row('event_msg', {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 500_000,
          cached_input_tokens: 300_000,
          output_tokens: 25_000,
          reasoning_output_tokens: 5_000,
          total_tokens: 525_000,
        },
      },
    }),
  ]);

  const result = await readCurrentCodexGuard({ threadId, codexHome });
  assert.equal(result.status, 'ok');
  assert.equal(result.recommendation, 'continue');
  assert.equal(result.activity.toolCalls, 1);
  assert.deepEqual(result.signals, []);

  await writeFile(
    resolve(root, 'repo-context.json'),
    JSON.stringify({
      schemaVersion: 1,
      codex: {
        guard: {
          warning: { toolCalls: 1 },
          critical: { toolCalls: 2 },
        },
      },
    }),
  );
  const configuredOutput = [];
  const configuredExitCode = await runCli(
    ['--root', root, 'codex', 'guard', '--current', '--codex-home', codexHome, '--mcp'],
    {
      stdout: { write: (value) => configuredOutput.push(value) },
      stderr: { write() {} },
    },
    {
      environment: { CODEX_THREAD_ID: threadId },
    },
  );
  assert.equal(configuredExitCode, 0);
  const configured = JSON.parse(configuredOutput.join(''));
  assert.equal(configured.data.status, 'warning');
  assert.equal(configured.data.thresholds.warning.toolCalls, 1);
  assert.deepEqual(
    configured.data.signals.map(({ code }) => code),
    ['tool_churn'],
  );

  const overriddenOutput = [];
  const overriddenExitCode = await runCli(
    [
      '--root',
      root,
      'codex',
      'guard',
      '--current',
      '--codex-home',
      codexHome,
      '--warning-threshold',
      'toolCalls=2',
      '--mcp',
    ],
    {
      stdout: { write: (value) => overriddenOutput.push(value) },
      stderr: { write() {} },
    },
    {
      environment: { CODEX_THREAD_ID: threadId },
    },
  );
  assert.equal(overriddenExitCode, 0);
  const overridden = JSON.parse(overriddenOutput.join(''));
  assert.equal(overridden.data.status, 'ok');
  assert.equal(overridden.data.thresholds.warning.toolCalls, 2);
});

test('requires current-task identity in the API and CLI', async () => {
  await assert.rejects(
    readCurrentCodexGuard({
      codexHome: '/tmp/unused-codex-home',
      environment: {},
    }),
    /CODEX_THREAD_ID is unavailable/,
  );
  const errors = [];
  const exitCode = await runCli(
    ['codex', 'guard', '--mcp'],
    {
      stdout: { write() {} },
      stderr: { write: (value) => errors.push(value) },
    },
    { environment: {} },
  );
  assert.equal(exitCode, 1);
  assert.equal(JSON.parse(errors.join('')).error.code, 'CODEX_GUARD_CURRENT_REQUIRED');

  await assert.rejects(
    readCurrentCodexGuard({
      threadId,
      codexHome: '/tmp/unused-codex-home',
      warningThresholds: { toolCalls: 301 },
      criticalThresholds: { toolCalls: 300 },
    }),
    /warning threshold "toolCalls" cannot exceed its critical threshold/,
  );
});
