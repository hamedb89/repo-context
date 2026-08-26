import { execFile } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { repoRelativePath } from './primitives.js';

const execFileAsync = promisify(execFile);
const protectedDirectories = new Set(['node_modules', 'build', 'coverage']);
const lockfiles = new Set([
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'Gemfile.lock',
  'composer.lock',
  'go.sum',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
]);
const sourceExtensions = new Set([
  '.cjs',
  '.cpp',
  '.css',
  '.go',
  '.h',
  '.hpp',
  '.html',
  '.java',
  '.js',
  '.jsx',
  '.kt',
  '.m',
  '.rs',
  '.scss',
  '.sh',
  '.sql',
  '.swift',
  '.ts',
  '.tsx',
  '.vue',
  '.xml',
]);
const documentationExtensions = new Set(['.adoc', '.md', '.mdx', '.rst', '.txt']);

const normalizedPaths = (paths) =>
  new Set(
    (Array.isArray(paths) ? paths : [])
      .map((path) => {
        try {
          return repoRelativePath(String(path)).replace(/\/$/, '');
        } catch {
          return '';
        }
      })
      .filter(Boolean),
  );

const isUnder = (path, parent) => path === parent || path.startsWith(`${parent}/`);

const isConfiguredIgnored = (path, ignoredPaths) =>
  [...ignoredPaths].some((ignoredPath) => isUnder(path, ignoredPath));

const isProtected = (path) => path.split('/').some((segment) => protectedDirectories.has(segment));

const categoryFor = (path) => {
  const name = path.split('/').pop() ?? path;
  const lowerPath = path.toLowerCase();
  const extension = name.includes('.') ? `.${name.split('.').pop().toLowerCase()}` : '';

  if (/(^|[._-])(generated|gen)([._-]|$)/i.test(name) || /(^|\/)generated\//i.test(path)) {
    return 'generated';
  }
  if (lockfiles.has(name)) return 'lockfile';
  if (documentationExtensions.has(extension) || /(^|\/)(docs?|documentation)\//.test(lowerPath)) {
    return 'docs';
  }
  if (sourceExtensions.has(extension)) return 'source';
  return 'other';
};

const trackedAndUntrackedPaths = async (context) => {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--'],
      { cwd: context.rootDirectory, maxBuffer: 20 * 1024 * 1024 },
    );
    return stdout.split('\0').filter(Boolean);
  } catch {
    try {
      const { stdout } = await execFileAsync('rg', ['--files', '--hidden', '-g', '!.git/**'], {
        cwd: context.rootDirectory,
        maxBuffer: 20 * 1024 * 1024,
      });
      return stdout.split('\n').filter(Boolean);
    } catch {
      return [];
    }
  }
};

const repositorySource = async (context) => {
  try {
    const [{ stdout: commit }, { stdout: status }] = await Promise.all([
      execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: context.rootDirectory }),
      execFileAsync('git', ['status', '--porcelain', '--untracked-files=all', '-z'], {
        cwd: context.rootDirectory,
        maxBuffer: 20 * 1024 * 1024,
      }),
    ]);
    return { commit: commit.trim() || null, dirty: status.length > 0 };
  } catch {
    return { commit: null, dirty: false };
  }
};

const safeFileSize = async (rootDirectory, path) => {
  const candidate = resolve(rootDirectory, path);
  const relativePath = relative(rootDirectory, candidate);
  if (
    !relativePath ||
    relativePath === '..' ||
    relativePath.startsWith('../') ||
    isAbsolute(relativePath)
  ) {
    return null;
  }
  try {
    const details = await lstat(candidate);
    return details.isFile() ? details.size : null;
  } catch {
    return null;
  }
};

export const auditRepositoryTokenCosts = async (context, options = {}) => {
  const ignoredPaths = normalizedPaths(context?.config?.source?.ignoredPaths);
  const explicitlyIncluded = normalizedPaths(options.includePaths);
  const limitValue = Number(options.limit ?? 30);
  const limit = Number.isFinite(limitValue) ? Math.max(0, Math.floor(limitValue)) : 30;
  const paths = [...new Set(await trackedAndUntrackedPaths(context))]
    .filter((path) => !isConfiguredIgnored(path, ignoredPaths))
    .filter((path) => !isProtected(path) || isConfiguredIgnored(path, explicitlyIncluded));
  const files = [];
  const categoryCounts = { generated: 0, lockfile: 0, source: 0, docs: 0, other: 0 };

  for (const path of paths) {
    const bytes = await safeFileSize(context.rootDirectory, path);
    if (bytes === null) continue;
    const category = categoryFor(path);
    categoryCounts[category] += 1;
    files.push({ path, bytes, estimatedTokens: Math.ceil(bytes / 4) });
  }

  files.sort(
    (left, right) =>
      right.estimatedTokens - left.estimatedTokens || left.path.localeCompare(right.path),
  );
  const totals = {
    files: files.length,
    bytes: files.reduce((total, file) => total + file.bytes, 0),
    estimatedTokens: files.reduce((total, file) => total + file.estimatedTokens, 0),
  };

  return {
    schemaVersion: 1,
    source: await repositorySource(context),
    totals,
    categoryCounts,
    rankedFiles: files.slice(0, limit),
  };
};
