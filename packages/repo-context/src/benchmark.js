import { spawnSync } from 'node:child_process';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, relative, resolve } from 'node:path';

import { RepoContextError } from './errors.js';
import { estimateTextTokens, tokenEstimator } from './output.js';
import { repositorySourceState } from './repo-discovery.js';

const run = (context, command, args) => {
  const result = spawnSync(command, args, {
    cwd: context.rootDirectory,
    encoding: 'utf8',
    maxBuffer: 30 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new RepoContextError(
      result.stderr.trim() || `${command} exited with status ${result.status}.`,
      { code: 'BENCHMARK_COMMAND_FAILED', data: { command, args } },
    );
  }
  return result.stdout;
};

const metrics = (context, command) => {
  const output = run(context, '/bin/sh', ['-lc', command]);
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
  await mkdir(artifactDirectory, { recursive: true });
  const recordedScenarios = [];
  for (const scenario of scenarios) {
    const exportPath = resolve(artifactDirectory, `${scenario.id}.hyperfine.json`);
    run(context, 'hyperfine', [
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
    const query = { ...results[0], ...metrics(context, scenario.query) };
    const browse = { ...results[1], ...metrics(context, scenario.browse) };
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
      hyperfine: run(context, 'hyperfine', ['--version']).trim(),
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
