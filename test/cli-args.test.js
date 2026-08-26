import assert from 'node:assert/strict';
import { test } from 'node:test';

import { parseCliArgs } from '../packages/repo-context/src/cli-args.js';

test('normalizes global options wherever they occur and implies JSON for MCP', () => {
  assert.deepEqual(
    parseCliArgs([
      'feedback',
      '--root',
      '/tmp/repo',
      'record',
      '--useful',
      'one.js',
      '--mcp',
      '--useful',
      'two.js',
      '--knowledge',
      'knowledge.dsl',
    ]),
    {
      commandArgs: ['feedback', 'record', '--useful', 'one.js', '--useful', 'two.js'],
      globalOptions: {
        root: '/tmp/repo',
        knowledge: 'knowledge.dsl',
        mcp: true,
        json: true,
      },
    },
  );
});

test('rejects unknown options and missing known option values', () => {
  assert.throws(() => parseCliArgs(['orient', '--unknown']), {
    code: 'ARGUMENT_UNKNOWN',
  });
  assert.throws(() => parseCliArgs(['search', '--limit']), {
    code: 'ARGUMENT_REQUIRED',
  });
});

test('preserves repeated threshold and valued command options', () => {
  assert.deepEqual(
    parseCliArgs([
      'codex',
      'guard',
      '--current',
      '--warning-threshold',
      'toolCalls=2',
      '--warning-threshold',
      'inputTokens=3',
    ]).commandArgs,
    [
      'codex',
      'guard',
      '--current',
      '--warning-threshold',
      'toolCalls=2',
      '--warning-threshold',
      'inputTokens=3',
    ],
  );
});
