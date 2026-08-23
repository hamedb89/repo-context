import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { loadRepoContext, workspaceGraph } from '../packages/repo-context/src/index.js';
import {
  buildWorkspaceGraphRescueFixture,
  runGraphRescueExperiment,
  tokenizeGraphRescueText,
} from './graph-rescue-experiment.js';

const execFileAsync = promisify(execFile);
const hash = (value, length = 24) =>
  createHash('sha256').update(String(value)).digest('hex').slice(0, length);

const git = async (root, args) => {
  const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
    maxBuffer: 20 * 1024 * 1024,
  });
  return stdout.trim();
};

const materializeRevision = async (root, revision) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), 'repo-context-history-'));
  const snapshotRoot = join(temporaryRoot, 'snapshot');
  const archivePath = join(temporaryRoot, 'snapshot.tar');
  await mkdir(snapshotRoot);
  try {
    await execFileAsync('git', [
      '-C',
      root,
      'archive',
      '--format=tar',
      '--output',
      archivePath,
      revision,
    ]);
    await execFileAsync('tar', ['-xf', archivePath, '-C', snapshotRoot]);
    await rm(archivePath, { force: true });
    return { temporaryRoot, snapshotRoot };
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }
};

const workspaceForPath = (workspaces, path) =>
  workspaces
    .filter((workspace) => path === workspace.path || path.startsWith(`${workspace.path}/`))
    .sort((left, right) => right.path.length - left.path.length)[0];

const collectLexicalEvidence = async (snapshotRoot, workspaces, task) => {
  const evidence = Object.fromEntries(workspaces.map(({ id }) => [id, []]));
  const workspacePaths = workspaces.map(({ path }) => path);
  for (const term of tokenizeGraphRescueText(task)) {
    let stdout = '';
    try {
      const result = await execFileAsync(
        'rg',
        [
          '--files-with-matches',
          '--ignore-case',
          '--fixed-strings',
          '--glob',
          '!*.lock',
          '--glob',
          '!*.png',
          '--glob',
          '!*.jpg',
          '--glob',
          '!*.jpeg',
          '--glob',
          '!*.gif',
          '--glob',
          '!*.pdf',
          '--',
          term,
          ...workspacePaths,
        ],
        {
          cwd: snapshotRoot,
          maxBuffer: 20 * 1024 * 1024,
        },
      );
      stdout = result.stdout;
    } catch (error) {
      if (error?.code !== 1) throw error;
      stdout = error.stdout ?? '';
    }
    const matchedWorkspaceIds = new Set(
      stdout
        .split('\n')
        .filter(Boolean)
        .map((path) => workspaceForPath(workspaces, path)?.id)
        .filter(Boolean),
    );
    for (const workspace of workspaces) {
      const pathTerms = tokenizeGraphRescueText(`${workspace.id} ${workspace.path}`);
      if (matchedWorkspaceIds.has(workspace.id) || pathTerms.includes(term)) {
        evidence[workspace.id].push(term);
      }
    }
  }
  return evidence;
};

export const runHistoricalWorkspaceGraphRescue = async (target, options) => {
  const commit = await git(target.root, ['rev-parse', '--verify', `${options.commit}^{commit}`]);
  const parent = await git(target.root, ['rev-parse', `${commit}^`]);
  const [task, changedOutput] = await Promise.all([
    options.task ?? git(target.root, ['show', '-s', '--format=%s', commit]),
    git(target.root, ['diff-tree', '--no-commit-id', '--name-only', '-r', '-M', parent, commit]),
  ]);
  const changedPaths = changedOutput.split('\n').filter(Boolean);
  const snapshot = await materializeRevision(target.root, parent);
  try {
    const context = await loadRepoContext(snapshot.snapshotRoot);
    const graphInput = await workspaceGraph(context);
    const requiredWorkspaceIds = [
      ...new Set(
        changedPaths
          .map((path) => workspaceForPath(graphInput.workspaces, path)?.id)
          .filter(Boolean),
      ),
    ].sort();
    if (requiredWorkspaceIds.length < 2) {
      throw new Error('Historical case must change at least two parent-visible workspaces.');
    }
    if (!requiredWorkspaceIds.includes(options.seedWorkspaceId)) {
      throw new Error(
        `Seed workspace "${options.seedWorkspaceId}" was not changed by the selected commit.`,
      );
    }
    const lexicalEvidenceByWorkspaceId = await collectLexicalEvidence(
      snapshot.snapshotRoot,
      graphInput.workspaces,
      task,
    );
    const fixture = buildWorkspaceGraphRescueFixture(graphInput, {
      id: `${target.id}-historical-workspaces`,
      task,
      seedWorkspaceId: options.seedWorkspaceId,
      requiredWorkspaceIds,
      lexicalEvidenceByWorkspaceId,
    });
    const result = runGraphRescueExperiment(fixture, {
      maximumTokens: options.maximumTokens,
      maximumArtifacts: options.maximumArtifacts,
      maximumDepth: options.maximumDepth,
    });
    return {
      ...result,
      experiment: 'historical-workspace-graph-rescue',
      historicalCase: {
        targetId: target.id,
        commitFingerprint: hash(commit),
        parentSnapshotFingerprint: hash(parent),
        changedPaths: changedPaths.length,
        changedWorkspaces: requiredWorkspaceIds.length,
        seedWorkspaceId: options.seedWorkspaceId,
      },
      limitations: [
        'This uses a clean historical parent snapshot from a real repository.',
        ...result.limitations.filter(
          (limitation) => !limitation.startsWith('This synthetic fixture'),
        ),
        'A commit subject is a post-hoc proxy for a user task.',
        'Changed workspaces are weak relevance labels; not every changed workspace was necessarily needed as context.',
        'This evaluates workspace dependencies, not symbol-, state-, event-, or test-level relationships.',
      ],
    };
  } finally {
    await rm(snapshot.temporaryRoot, { recursive: true, force: true });
  }
};

const parseArguments = (args) => {
  let target;
  let commit;
  let seedWorkspaceId;
  let task;
  let output;
  let pretty = false;
  let maximumTokens = 800;
  let maximumArtifacts = 12;
  let maximumDepth = 2;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--target') {
      const value = args[++index];
      const separator = value?.indexOf('=') ?? -1;
      if (separator < 1 || separator === value.length - 1) {
        throw new Error('--target requires <opaque-id>=<repository-root>.');
      }
      target = {
        id: value.slice(0, separator),
        root: value.slice(separator + 1),
      };
    } else if (argument === '--commit') {
      commit = args[++index];
    } else if (argument === '--seed') {
      seedWorkspaceId = args[++index];
    } else if (argument === '--task') {
      task = args[++index];
    } else if (argument === '--budget') {
      maximumTokens = Number(args[++index]);
    } else if (argument === '--maximum-artifacts') {
      maximumArtifacts = Number(args[++index]);
    } else if (argument === '--depth') {
      maximumDepth = Number(args[++index]);
    } else if (argument === '--output') {
      output = args[++index];
    } else if (argument === '--pretty') {
      pretty = true;
    } else {
      throw new Error(`Unknown argument "${argument}".`);
    }
  }
  if (!target) throw new Error('--target is required.');
  if (!commit) throw new Error('--commit is required.');
  if (!seedWorkspaceId) throw new Error('--seed is required.');
  for (const [name, value] of Object.entries({
    '--budget': maximumTokens,
    '--maximum-artifacts': maximumArtifacts,
    '--depth': maximumDepth,
  })) {
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`${name} requires a positive integer.`);
    }
  }
  return {
    target,
    output,
    pretty,
    options: {
      commit,
      seedWorkspaceId,
      task,
      maximumTokens,
      maximumArtifacts,
      maximumDepth,
    },
  };
};

const main = async () => {
  const { target, output, pretty, options } = parseArguments(process.argv.slice(2));
  const result = await runHistoricalWorkspaceGraphRescue(target, options);
  const serialized = `${JSON.stringify(result, null, pretty ? 2 : undefined)}\n`;
  if (output) {
    const absoluteOutput = resolve(output);
    await mkdir(dirname(absoluteOutput), { recursive: true });
    await writeFile(absoluteOutput, serialized);
  }
  process.stdout.write(serialized);
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
