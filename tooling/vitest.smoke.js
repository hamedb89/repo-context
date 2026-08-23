import { describe, expect, it } from 'vitest';

import { defaultConfig, loadRepoContext } from '../packages/repo-context/src/index.js';

describe('workspace tooling', () => {
  it('loads the public core package and its repository config', async () => {
    const context = await loadRepoContext(process.cwd());
    expect(context.config.schemaVersion).toBe(1);
    expect(defaultConfig.context.artifactPath).toBe('.f/repo-map.json');
  });
});
