import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { RepoContextError } from './errors.js';

const execFileAsync = promisify(execFile);

const runGit = async (context, args) => {
  const { stdout } = await execFileAsync('git', args, {
    cwd: context.rootDirectory,
    maxBuffer: 20 * 1024 * 1024,
  });
  return stdout;
};

const gitValue = async (context, args) => {
  try {
    return (await runGit(context, args)).trim() || null;
  } catch {
    return null;
  }
};

const ensureGitWorktree = async (context) => {
  const root = await gitValue(context, ['rev-parse', '--show-toplevel']);
  if (!root) {
    throw new RepoContextError('The repository root is not a Git worktree.', {
      code: 'WORKTREE_UNAVAILABLE',
    });
  }
  return root;
};

const parseStatus = (output) => {
  const tracked = [];
  const untracked = [];
  const entries = output ? output.split('\0').filter(Boolean) : [];

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3);
    if (!path) continue;

    // Porcelain v1 reports the destination path first and the old path as a
    // second NUL-delimited field for renames and copies.
    const category = status === '??' ? 'untracked' : 'tracked';
    (category === 'untracked' ? untracked : tracked).push(path);
    if ((status.includes('R') || status.includes('C')) && entries[index + 1]) index += 1;
  }

  return {
    tracked: [...new Set(tracked)].sort(),
    untracked: [...new Set(untracked)].sort(),
  };
};

const mergeBase = async (context, head, requestedBase, upstream) => {
  const base = requestedBase ?? upstream;
  if (!base || !head) return null;
  return gitValue(context, ['merge-base', head, base]);
};

export const inspectWorktree = async (context, options = {}) => {
  await ensureGitWorktree(context);

  const [branch, head, upstream, status] = await Promise.all([
    gitValue(context, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
    gitValue(context, ['rev-parse', 'HEAD']),
    gitValue(context, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']),
    runGit(context, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
  ]);
  const base = await mergeBase(context, head, options.base ?? null, upstream);
  const dirtyFiles = parseStatus(status);
  const changedPaths = [...new Set([...dirtyFiles.tracked, ...dirtyFiles.untracked])].sort();

  return {
    schemaVersion: 1,
    source: 'git',
    branch,
    base,
    head,
    dirtyFiles,
    counts: {
      tracked: dirtyFiles.tracked.length,
      untracked: dirtyFiles.untracked.length,
      total: changedPaths.length,
    },
    changedPaths,
  };
};

export const createWorktreeHandoff = async (context, options = {}) => {
  const inspection = await inspectWorktree(context, options);
  const { counts } = inspection;
  const summary =
    counts.total === 0
      ? 'Working tree is clean.'
      : `${counts.total} changed path(s): ${counts.tracked} tracked, ${counts.untracked} untracked.`;
  const handoff = {
    schemaVersion: 1,
    source: inspection.source,
    branch: inspection.branch,
    base: inspection.base,
    head: inspection.head,
    changedPaths: inspection.changedPaths,
    summary,
  };

  if (typeof options.task === 'string' && options.task.trim()) handoff.task = options.task;
  if (typeof options.scope === 'string' && options.scope.trim()) handoff.scope = options.scope;
  return handoff;
};
