import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';

import {
  analyzeCodexTokenUsage,
  formatCodexTokenUsage,
} from '../packages/repo-context/src/index.js';
import { runCli } from '../packages/repo-context/src/cli.js';

const writeJsonl = async (path, rows, trailing = '') => {
  await mkdir(resolve(path, '..'), { recursive: true });
  await writeFile(path, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n${trailing}`);
};

const tokenEvent = (timestamp, usage) => ({
  timestamp,
  type: 'event_msg',
  payload: {
    type: 'token_count',
    info: { total_token_usage: usage },
  },
});

const codexFixture = async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'repo-context-codex-usage-'));
  const current = resolve(root, 'sessions/2026/07/28');
  const archived = resolve(root, 'archived_sessions');
  await writeJsonl(
    resolve(current, 'main.jsonl'),
    [
      {
        timestamp: '2026-07-28T10:00:00.000Z',
        type: 'session_meta',
        payload: {
          session_id: 'task-a',
          id: 'task-a',
          cwd: '/private/work/project-a',
          thread_source: 'user',
        },
      },
      {
        timestamp: '2026-07-28T10:00:01.000Z',
        type: 'turn_context',
        payload: { model: 'gpt-main', effort: 'high' },
      },
      {
        timestamp: '2026-07-28T10:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'PRIVATE PROMPT CONTENT' }],
        },
      },
      tokenEvent('2026-07-28T10:01:00.000Z', {
        input_tokens: 100,
        cached_input_tokens: 40,
        output_tokens: 20,
        reasoning_output_tokens: 5,
        total_tokens: 120,
      }),
      {
        timestamp: '2026-07-29T09:00:00.000Z',
        type: 'event_msg',
        payload: { type: 'task_started' },
      },
      {
        timestamp: '2026-07-29T09:00:01.000Z',
        type: 'response_item',
        payload: { type: 'function_call' },
      },
      {
        timestamp: '2026-07-29T09:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'next' }],
        },
      },
      {
        timestamp: '2026-07-29T09:00:03.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'Continue.' }],
        },
      },
      {
        timestamp: '2026-07-29T09:00:04.000Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{ type: 'text', text: 'okay next' }],
        },
      },
      tokenEvent('2026-07-29T09:01:00.000Z', {
        input_tokens: 250,
        cached_input_tokens: 140,
        output_tokens: 50,
        reasoning_output_tokens: 10,
        total_tokens: 300,
      }),
      tokenEvent('2026-07-29T10:01:00.000Z', {
        input_tokens: 20,
        cached_input_tokens: 0,
        output_tokens: 5,
        reasoning_output_tokens: 1,
        total_tokens: 25,
      }),
    ],
    '{malformed-json\n',
  );

  await writeJsonl(resolve(current, 'subagent.jsonl'), [
    {
      timestamp: '2026-07-29T09:00:00.000Z',
      type: 'session_meta',
      payload: {
        session_id: 'task-a',
        id: 'worker-a',
        parent_thread_id: 'task-a',
        cwd: '/private/work/project-a',
        thread_source: 'subagent',
        source: { subagent: { other: 'guardian' } },
      },
    },
    {
      timestamp: '2026-07-29T09:00:01.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-worker', effort: 'low' },
    },
    {
      timestamp: '2026-07-29T09:00:01.500Z',
      type: 'session_meta',
      payload: {
        session_id: 'task-a',
        id: 'task-a',
        cwd: '/private/work/project-a',
        thread_source: 'user',
      },
    },
    tokenEvent('2026-07-29T09:02:00.000Z', {
      input_tokens: 80,
      cached_input_tokens: 60,
      output_tokens: 20,
      reasoning_output_tokens: 8,
      total_tokens: 100,
    }),
  ]);

  await writeJsonl(resolve(archived, 'task-b.jsonl'), [
    {
      timestamp: '2026-07-29T11:00:00.000Z',
      type: 'session_meta',
      payload: {
        session_id: 'task-b',
        id: 'task-b',
        cwd: '/private/work/project-b',
        thread_source: 'user',
      },
    },
    {
      timestamp: '2026-07-29T11:00:01.000Z',
      type: 'turn_context',
      payload: { model: 'gpt-main', effort: 'medium' },
    },
    tokenEvent('2026-07-29T11:01:00.000Z', {
      input_tokens: 50,
      cached_input_tokens: 0,
      output_tokens: 10,
      reasoning_output_tokens: 0,
      total_tokens: 60,
    }),
  ]);
  return root;
};

test('aggregates Codex token deltas across tasks without retaining prompts or paths', async (t) => {
  const codexHome = await codexFixture();
  t.after(() => rm(codexHome, { recursive: true, force: true }));

  const usage = await analyzeCodexTokenUsage({
    codexHome,
    days: 1,
    endDate: '2026-07-29',
    timeZone: 'UTC',
    limit: 1,
    now: new Date('2026-07-30T00:00:00.000Z'),
  });

  assert.deepEqual(usage.range, {
    startDate: '2026-07-29',
    endDate: '2026-07-29',
    days: 1,
    timeZone: 'UTC',
  });
  assert.equal(usage.coverage.filesDiscovered, 3);
  assert.equal(usage.coverage.filesScanned, 3);
  assert.equal(usage.coverage.sessionsWithUsage, 3);
  assert.equal(usage.coverage.tasksWithUsage, 2);
  assert.equal(usage.coverage.malformedRecords, 1);
  assert.deepEqual(
    {
      inputTokens: usage.totals.inputTokens,
      cachedInputTokens: usage.totals.cachedInputTokens,
      uncachedInputTokens: usage.totals.uncachedInputTokens,
      outputTokens: usage.totals.outputTokens,
      reasoningOutputTokens: usage.totals.reasoningOutputTokens,
      totalTokens: usage.totals.totalTokens,
      modelCalls: usage.totals.modelCalls,
      turns: usage.totals.turns,
      toolCalls: usage.totals.toolCalls,
    },
    {
      inputTokens: 300,
      cachedInputTokens: 160,
      uncachedInputTokens: 140,
      outputTokens: 65,
      reasoningOutputTokens: 14,
      totalTokens: 365,
      modelCalls: 4,
      turns: 1,
      toolCalls: 1,
    },
  );
  assert.equal(usage.totals.cacheHitPercent, 53.33);
  assert.equal(usage.totals.userPrompts, 3);
  assert.equal(usage.totals.continuationPrompts, 3);
  assert.equal(usage.totals.continuationPromptPercent, 100);
  assert.equal(usage.topTasks.length, 1);
  assert.equal(usage.topTasks[0].taskId, 'task-a');
  assert.equal(usage.topTasks[0].totalTokens, 305);
  assert.equal(usage.topTasks[0].userTokens, 205);
  assert.equal(usage.topTasks[0].subagentTokens, 100);
  assert.equal(usage.byProject[0].project, 'project-a');
  assert.equal(
    usage.byWorkerKind.some(({ workerKind }) => workerKind === 'subagent:guardian'),
    true,
  );
  assert.equal(usage.signals[0].code, 'TASK_CONCENTRATION');
  assert.equal(
    usage.signals.some(({ code }) => code === 'REPEATED_CONTINUATION'),
    true,
  );

  const serialized = JSON.stringify(usage);
  assert.equal(serialized.includes('PRIVATE PROMPT CONTENT'), false);
  assert.equal(serialized.includes('/private/work'), false);
  assert.deepEqual(usage.privacy, {
    promptContentIncluded: false,
    fullPathsIncluded: false,
  });
  assert.match(formatCodexTokenUsage(usage), /Codex used 365 tokens/);
  assert.match(formatCodexTokenUsage(usage, { explain: true }), /Request a short handoff/);
});

test('exposes Codex token tracing through the CLI', async (t) => {
  const codexHome = await codexFixture();
  const repositoryRoot = await mkdtemp(resolve(tmpdir(), 'repo-context-cli-'));
  t.after(() =>
    Promise.all([
      rm(codexHome, { recursive: true, force: true }),
      rm(repositoryRoot, { recursive: true, force: true }),
    ]),
  );
  const output = [];
  const errors = [];

  const exitCode = await runCli(
    [
      '--root',
      repositoryRoot,
      'codex',
      'usage',
      '--codex-home',
      codexHome,
      '--days',
      '1',
      '--date',
      '2026-07-29',
      '--timezone',
      'UTC',
      '--limit',
      '1',
      '--json',
    ],
    {
      stdout: { write: (value) => output.push(value) },
      stderr: { write: (value) => errors.push(value) },
    },
  );

  assert.equal(exitCode, 0);
  assert.equal(errors.length, 0);
  const receipt = JSON.parse(output.join(''));
  assert.equal(receipt.command, 'codex usage');
  assert.equal(receipt.data.totals.totalTokens, 365);
  assert.equal(receipt.data.topTasks.length, 1);
});

test('validates Codex usage date and time-zone options', async () => {
  await assert.rejects(analyzeCodexTokenUsage({ endDate: '2026-02-30' }), /real calendar date/);
  await assert.rejects(analyzeCodexTokenUsage({ timeZone: 'Not/A_Timezone' }), /Invalid time zone/);
});
