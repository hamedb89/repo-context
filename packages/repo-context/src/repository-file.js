import { readFile, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

import { RepoContextError } from './errors.js';
import { isWithinRepository, repoRelativePath } from './primitives.js';

export const readRepositoryFile = async (context, path, options) => {
  const root = await realpath(context.rootDirectory);
  const candidate = await realpath(resolve(root, repoRelativePath(path)));
  if (!isWithinRepository(root, candidate)) {
    throw new RepoContextError('Resolved file must remain inside the repository root.', {
      code: 'FILE_OUTSIDE_REPOSITORY',
    });
  }
  return readFile(candidate, options);
};
