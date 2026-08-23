import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

import { RepoContextError } from './errors.js';

const withinRoot = (root, candidate) => {
  const path = relative(root, candidate);
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path);
};

export const readRepositoryFile = async (context, path, options) => {
  const root = await realpath(context.rootDirectory);
  const candidate = await realpath(resolve(root, path));
  if (!withinRoot(root, candidate)) {
    throw new RepoContextError('Resolved file must remain inside the repository root.', {
      code: 'FILE_OUTSIDE_REPOSITORY',
    });
  }
  return readFile(candidate, options);
};
