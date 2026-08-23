import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { RepoContextError } from './errors.js';

const releaseTypes = new Set(['patch', 'minor', 'major']);

export const createReleaseChangeset = async (context, releaseType) => {
  if (!releaseTypes.has(releaseType)) {
    throw new RepoContextError('Release type must be patch, minor, or major.', {
      code: 'RELEASE_TYPE_INVALID',
    });
  }
  let packageInfo;
  try {
    packageInfo = JSON.parse(
      await readFile(resolve(context.rootDirectory, 'packages/repo-context/package.json'), 'utf8'),
    );
  } catch {
    throw new RepoContextError('Public package manifest was not found.', {
      code: 'RELEASE_PACKAGE_MISSING',
    });
  }
  const stamp = new Date()
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14);
  const filename = `repo-context-${stamp}-${releaseType}.md`;
  await mkdir(resolve(context.rootDirectory, '.changeset'), { recursive: true });
  await writeFile(
    resolve(context.rootDirectory, '.changeset', filename),
    `---\n"${packageInfo.name}": ${releaseType}\n---\n\nRelease ${releaseType} for ${packageInfo.name}.\n`,
    { flag: 'wx', mode: 0o600 },
  );
  return {
    package: packageInfo.name,
    currentVersion: packageInfo.version,
    releaseType,
    changeset: `.changeset/${filename}`,
  };
};
