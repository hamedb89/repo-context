import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  absolutePath,
  fingerprint,
  identifier,
  repoRelativePath,
  shellCommand,
} from '../packages/repo-context/src/index.js';

test('validates repository value primitives at the boundary', () => {
  assert.equal(repoRelativePath('./packages/repo-context/'), 'packages/repo-context');
  assert.equal(identifier('  context  '), 'context');
  assert.equal(shellCommand('bun test'), 'bun test');
  assert.equal(fingerprint('0123456789abcdef'), '0123456789abcdef');
  assert.equal(absolutePath('/tmp/repo-context'), '/tmp/repo-context');

  assert.throws(() => repoRelativePath('../outside'), { code: 'VALUE_INVALID' });
  assert.throws(() => absolutePath('relative/path'), { code: 'VALUE_INVALID' });
  assert.throws(() => shellCommand('bun\ntest'), { code: 'VALUE_INVALID' });
  assert.throws(() => fingerprint('not-a-fingerprint'), { code: 'VALUE_INVALID' });
});
