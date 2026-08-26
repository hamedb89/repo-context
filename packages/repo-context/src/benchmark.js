import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';

import { createCommandRunner } from './command-runner.js';
import { RepoContextError } from './errors.js';
import { estimateTextTokens, tokenEstimator } from './output.js';
import { repositorySourceState } from './repo-discovery.js';

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\"'\"'")}'`;

const run = async (runner, command, args = []) => {
  try {
    const result = await runner([command, ...args].map(shellQuote).join(' '));
    return result.stdout;
  } catch (error) {
    if (typeof error?.code === 'string' && !error?.stderr) throw error;
    throw new RepoContextError(error?.stderr?.trim() || error?.message || `${command} failed.`, {
      code: 'BENCHMARK_COMMAND_FAILED',
      data: { command, args },
    });
  }
};

const metrics = async (runner, command) => {
  const output = await run(runner, '/bin/sh', ['-lc', command]);
  const bytes = Buffer.byteLength(output);
  return {
    bytes,
    estimatedTokens: estimateTextTokens(output),
    lines: output ? output.trimEnd().split('\n').length : 0,
  };
};

export const benchmarkRepositoryQueries = async (context, options = {}) => {
  const runs = options.runs ?? 8;
  const warmup = options.warmup ?? 2;
  const scenarios = context.config.benchmark.scenarios;
  if (scenarios.length === 0) {
    throw new RepoContextError('No repository query benchmark scenarios are configured.', {
      code: 'BENCHMARK_SCENARIOS_MISSING',
    });
  }
  const artifactDirectory = resolve(
    context.rootDirectory,
    context.config.benchmark.artifactDirectory,
  );
  const runner =
    options.commandRunner ??
    createCommandRunner({
      cwd: context.rootDirectory,
      maxBuffer: 30 * 1024 * 1024,
      stdoutLimit: 30 * 1024 * 1024,
      stderrLimit: 30 * 1024 * 1024,
    });
  await mkdir(artifactDirectory, { recursive: true });
  const recordedScenarios = [];
  for (const scenario of scenarios) {
    const exportPath = resolve(artifactDirectory, `${scenario.id}.hyperfine.json`);
    await run(runner, 'hyperfine', [
      '--warmup',
      String(warmup),
      '--runs',
      String(runs),
      '--export-json',
      exportPath,
      scenario.query,
      scenario.browse,
    ]);
    const results = JSON.parse(await readFile(exportPath, 'utf8')).results;
    const query = { ...results[0], ...(await metrics(runner, scenario.query)) };
    const browse = { ...results[1], ...(await metrics(runner, scenario.browse)) };
    recordedScenarios.push({
      id: scenario.id,
      commands: { query: scenario.query, browse: scenario.browse },
      query: {
        meanSeconds: query.mean,
        stddevSeconds: query.stddev,
        bytes: query.bytes,
        estimatedTokens: query.estimatedTokens,
        lines: query.lines,
      },
      browse: {
        meanSeconds: browse.mean,
        stddevSeconds: browse.stddev,
        bytes: browse.bytes,
        estimatedTokens: browse.estimatedTokens,
        lines: browse.lines,
      },
      comparison: {
        queryToBrowseLatencyRatio: browse.mean === 0 ? null : query.mean / browse.mean,
        estimatedTokensSaved: browse.estimatedTokens - query.estimatedTokens,
        estimatedTokenReductionPercent:
          browse.estimatedTokens === 0
            ? 0
            : ((browse.estimatedTokens - query.estimatedTokens) / browse.estimatedTokens) * 100,
        contextReductionPercent:
          browse.bytes === 0 ? 0 : ((browse.bytes - query.bytes) / browse.bytes) * 100,
      },
    });
  }
  const queryTokens = recordedScenarios.reduce(
    (total, scenario) => total + scenario.query.estimatedTokens,
    0,
  );
  const browseTokens = recordedScenarios.reduce(
    (total, scenario) => total + scenario.browse.estimatedTokens,
    0,
  );
  const totals = {
    queryEstimatedTokens: queryTokens,
    browseEstimatedTokens: browseTokens,
    estimatedTokensSaved: browseTokens - queryTokens,
    estimatedTokenReductionPercent:
      browseTokens === 0 ? 0 : ((browseTokens - queryTokens) / browseTokens) * 100,
  };
  const receipt = {
    schemaVersion: 1,
    command: `repo-context bench --runs ${runs} --warmup ${warmup}`,
    recordedAt: new Date().toISOString(),
    source: await repositorySourceState(context),
    environment: {
      platform: process.platform,
      architecture: process.arch,
      node: process.version,
      hyperfine: (await run(runner, 'hyperfine', ['--version'])).trim(),
    },
    settings: { runs, warmup },
    tokenEstimator: {
      id: tokenEstimator,
      exact: false,
      note: 'Directional estimate for mixed source and JSON output; not model billing.',
    },
    scenarios: recordedScenarios,
    totals,
  };
  const latestPath = resolve(artifactDirectory, 'latest.json');
  const historyPath = resolve(artifactDirectory, 'history.jsonl');
  await writeFile(latestPath, `${JSON.stringify(receipt, null, 2)}\n`);
  await appendFile(historyPath, `${JSON.stringify(receipt)}\n`);
  let baseline = null;
  if (options.recordBaseline) {
    const configured = context.config.benchmark.baselinePath;
    if (!configured) {
      throw new RepoContextError('No benchmark baseline path is configured.', {
        code: 'BENCHMARK_BASELINE_MISSING',
      });
    }
    const baselinePath = resolve(context.rootDirectory, configured);
    await mkdir(dirname(baselinePath), { recursive: true });
    await writeFile(baselinePath, `${JSON.stringify(receipt, null, 2)}\n`);
    baseline = configured;
  }
  return {
    ok: true,
    latest: relative(context.rootDirectory, latestPath),
    history: relative(context.rootDirectory, historyPath),
    baseline,
    totals,
    scenarios: recordedScenarios.map(({ id, comparison }) => ({
      id,
      ...comparison,
    })),
  };
};
