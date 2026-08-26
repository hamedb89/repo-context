import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createCommandRunner } from '../packages/repo-context/src/command-runner.js';

test('injects exec and bounds command output', async () => {
  let received;
  const runner = createCommandRunner({
    cwd: '/tmp/repository',
    maxBuffer: 1234,
    timeout: 250,
    stdoutLimit: 3,
    stderrLimit: 2,
    exec: async (command, options) => {
      received = { command, options };
      return { stdout: 'abcdef', stderr: 'wxyz' };
    },
  });

  const result = await runner('pnpm test');

  assert.deepEqual(received, {
    command: 'pnpm test',
    options: { cwd: '/tmp/repository', maxBuffer: 1234, timeout: 250 },
  });
  assert.deepEqual(result, { stdout: 'def', stderr: 'yz' });
});
