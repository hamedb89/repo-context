// @repo:domain core
// @repo:role application-entry
// @repo:flow command-dispatch

import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { benchmarkRepositoryQueries } from './benchmark.js';
import { benchmarkContextPack } from './ab-benchmark.js';
import { runEvaluationSuite } from './evaluation-suite.js';
import { runFalsificationSuite } from './falsification-suite.js';
import { loadRepoContext } from './config.js';
import { RepoContextError } from './errors.js';
import { countReferenceTokens, jsonWithTokenEstimate } from './output.js';
import { createContextPack } from './context-pack.js';
import { clearSemanticContextCache } from './semantic-context.js';
import {
  calibrateRepository,
  clearCalibrationCache,
  recordCalibrationFeedback,
} from './calibration.js';
import {
  measureRepositorySavings,
  recordRepositorySavings,
  summarizeRepositoryUsage,
} from './usage.js';
import { analyzeCodexTokenUsage, formatCodexTokenUsage } from './codex-usage.js';
import { codexGuardThresholds, formatCodexGuard, readCurrentCodexGuard } from './codex-guard.js';
import {
  compactDiscoveryResult,
  formatDiscoveryResult,
  agentInstructions,
  impactRepository,
  inspectRepositoryFile,
  orientRepository,
  searchRepository,
  whereRepositoryConcept,
} from './repo-discovery.js';
import { inspectRepoMap, inspectRepoMapDomain } from './repo-map.js';
import { compileRepoMap, validateContextTraces } from './context-trace.js';
import { listDiagnostics, recordDiagnostics, summarizeDiagnostics } from './diagnostics.js';
import { createReleaseChangeset } from './release.js';
import { auditKnowledge, queryKnowledge } from './knowledge/knowledge.js';
import { auditRepositoryTokenCosts } from './token-audit.js';
import { createWorktreeHandoff, inspectWorktree } from './worktree.js';
import { runAffectedVerification } from './verification.js';
import { parseCliArgs } from './cli-args.js';

const valueAfter = (args, name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};

const positiveInteger = (value, name, fallback) => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new RepoContextError(`${name} must be a positive integer.`, {
      code: 'ARGUMENT_INVALID',
    });
  }
  return parsed;
};

const nonNegativeInteger = (value, name, fallback) => {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new RepoContextError(`${name} must be a non-negative integer.`, {
      code: 'ARGUMENT_INVALID',
    });
  }
  return parsed;
};

const valuesAfter = (args, name) =>
  args.flatMap((value, index) =>
    value === name && args[index + 1] !== undefined ? [args[index + 1]] : [],
  );

const thresholdOverrides = (args, optionName) => {
  const allowed = Object.keys(codexGuardThresholds.warning);
  const overrides = {};
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] !== optionName) continue;
    const assignment = args[index + 1];
    const separator = assignment?.indexOf('=') ?? -1;
    const name = separator > 0 ? assignment.slice(0, separator) : '';
    const value = separator > 0 ? assignment.slice(separator + 1) : undefined;
    if (!allowed.includes(name)) {
      throw new RepoContextError(
        `${optionName} must use name=value; name must be one of: ${allowed.join(', ')}.`,
        { code: 'ARGUMENT_INVALID' },
      );
    }
    overrides[name] = positiveInteger(value, `${optionName} ${name}`, undefined);
  }
  return overrides;
};

const positionalArgs = (args, valuedOptions) => {
  const values = [];
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index];
    if (valuedOptions.has(value)) {
      index += 1;
      continue;
    }
    if (!value.startsWith('--')) values.push(value);
  }
  return values;
};

const codexSkill = (invocation) => `---
name: repo-context
description: Use bounded repository-context queries before broad exploration, and guard active Codex context before continuing broad or long-running work.
---

# Repository context

Before a bare continuation, scope change, or another broad implementation slice, run:

\`${invocation} codex guard --current --mcp\`

Run the guard at most once per turn. Continue normally for \`ok\`. For \`warning\`, finish only the current bounded slice and produce a compact handoff. For \`critical\`, do not start another broad slice; produce a handoff and fresh-task prompt unless the user explicitly says to continue anyway.

For repository-scoped work, start with:

\`${invocation} orient --summary --json\`

Follow returned next actions exactly. Use scoped repository-context queries before broad search. Re-run queries when the reported source commit or dirty fingerprint changes.
`;

const help = `repo-context

Usage:
  repo-context orient [--summary] [--json]
  repo-context agent instructions [--json]
  repo-context where <concept> [--summary] [--json]
  repo-context search <query> [--domain <id>] [--profile <name>] [--files] [--regex] [--rg-command] [--limit <count>] [--json]
  repo-context context <query> [--profile <name>] [--strategy <name>] [--budget <tokens>] [--window <lines>] [--limit <count>] [--semantic] [--json]
  repo-context calibrate [--if-stale] [--max-age-hours <hours>] [--max-cases <count>] [--json]
  repo-context cache clean [--json]
  repo-context cache semantic clean [--json]
  repo-context codex guard --current [--codex-home <path>] [--warning-threshold <name>=<value>] [--critical-threshold <name>=<value>] [--mcp] [--json]
  repo-context codex usage [--days <count>] [--date <YYYY-MM-DD>] [--timezone <name>] [--codex-home <path>] [--limit <count>] [--explain] [--json]
  repo-context feedback record --query <task> --useful <path> [--useful <path>] [--json]
  repo-context skill print --format codex
  repo-context skill install --format codex --path <directory> [--force]
  repo-context inspect file <path> [--json]
  repo-context impact <files...> [--changed] [--domain <id>] [--limit <count>]
  repo-context test affected <files...> [--changed] [--domain <id>]
  repo-context map inspect <domain> [--json]
  repo-context map check [--record-diagnostics] [--json]
  repo-context map etch [--json]
  repo-context repo map etch [--json]
  repo-context audit [--knowledge <path>] [--record-diagnostics] [--json]
  repo-context audit tokens [--limit <count>] [--json]
  repo-context query <expression> [--knowledge <path>] [--json]
  repo-context usage summarize [--limit <count>] [--json]
  repo-context worktree inspect [--base <ref>] [--json]
  repo-context worktree preflight [--base <ref>] [--json]
  repo-context worktree handoff [--task <name>] [--scope <path>] [--base <ref>] [--json]
  repo-context verify [--changed] [--plan] [--fail-fast] [--json]
  repo-context release <patch|minor|major> [--json]
  repo-context bench [--runs <count>] [--warmup <count>] [--record-baseline]
  repo-context bench ab <query> [--profile <name>] [--budget <tokens>] [--window <lines>] [--limit <count>] [--baseline-files <count>] [--expect <path>] [--allow-dirty] [--json]
  repo-context bench suite --suite <path> [--budget <tokens>] [--window <lines>] [--limit <count>] [--baseline-files <count>] [--allow-dirty] [--json]
  repo-context bench falsify --suite <path> [--max-cases <count>] [--budget <tokens>] [--window <lines>] [--limit <count>] [--baseline-files <count>] [--record-evidence] [--allow-dirty] [--json]

Global options:
  --root <path>      Repository root (defaults to the current directory)
  --config <path>    Configuration path, relative to the repository root
  --json             Emit structured JSON
  --mcp              Emit compact, non-interactive machine JSON
  --summary          Emit compact JSON with a directional token estimate
  --measure-savings  Report legacy and modeled context-token baselines
  --record-usage     Measure savings and append a local JSONL usage record

Codex guard threshold names:
  ${Object.keys(codexGuardThresholds.warning).join(', ')}
`;

export const runCli = async (
  args,
  io = { stdout: process.stdout, stderr: process.stderr },
  runtime = {},
) => {
  let parsedArgs;
  try {
    if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
      io.stdout.write(help);
      return 0;
    }
    parsedArgs = parseCliArgs(args);
    const { commandArgs, globalOptions } = parsedArgs;
    const runnerCwd = runtime.cwd ?? process.cwd();
    const rootDirectory = resolve(globalOptions.root ?? runnerCwd);
    const context = await loadRepoContext(rootDirectory, {
      configPath: globalOptions.config,
    });
    const mcp = Boolean(globalOptions.mcp);
    const json = globalOptions.json;
    const summary = Boolean(globalOptions.summary);
    const environment = runtime.environment ?? process.env;
    const measureSavings = Boolean(globalOptions.measureSavings || globalOptions.recordUsage);
    const recordUsage = Boolean(globalOptions.recordUsage);
    let command;
    let data;
    let text;
    let estimate = false;
    let exitCode = 0;
    if (commandArgs[0] === 'orient') {
      command = 'orient';
      data = await orientRepository(context);
      if (summary) {
        data = {
          source: data.source,
          health: data.health,
          domains: data.map.domains.map(({ id }) => id),
          profiles: Object.keys(context.config.search.profiles),
          capabilities: data.capabilities,
          workflow: {
            knownConcept: `${context.config.commands.invocation} where <concept> --summary --json`,
            changedFiles: `${context.config.commands.invocation} impact --changed --summary --json`,
          },
        };
      }
      text = `${data.health.map.toUpperCase()}: repository bootstrap receipt`;
    } else if (commandArgs[0] === 'agent' && commandArgs[1] === 'instructions') {
      command = 'agent instructions';
      data = await agentInstructions(context);
      data = {
        source: data.source,
        health: data.health,
        domains: data.map.domains.map(({ id }) => id),
        profiles: Object.keys(context.config.search.profiles),
        capabilities: data.capabilities,
        workflow: {
          knownConcept: `${context.config.commands.invocation} where <concept> --summary --json`,
          changedFiles: `${context.config.commands.invocation} impact --changed --summary --json`,
        },
      };
      text = `${data.health.map.toUpperCase()}: repository bootstrap receipt`;
    } else if (commandArgs[0] === 'where') {
      const concept = commandArgs[1];
      if (!concept) {
        throw new RepoContextError('where requires a concept.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'where';
      const result = await whereRepositoryConcept(context, concept);
      data = summary ? compactDiscoveryResult(result) : result;
      text = formatDiscoveryResult(result);
      estimate = true;
    } else if (commandArgs[0] === 'audit') {
      command = commandArgs[1] === 'tokens' ? 'audit tokens' : 'audit';
      data =
        command === 'audit tokens'
          ? await auditRepositoryTokenCosts(context, {
              limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', 30),
            })
          : await auditKnowledge(context, globalOptions.knowledge);
      if (command === 'audit tokens') {
        text = `Token audit: ${data.totals.estimatedTokens} estimated repository token(s) across ${data.totals.files} file(s).`;
      }
      if (commandArgs.includes('--record-diagnostics') && (data.issues?.length ?? 0) > 0) {
        data.diagnostics = await recordDiagnostics(context, command, data.issues);
      }
      if (command === 'audit') {
        text = `${data.status.toUpperCase()}: ${data.issues.length} knowledge issue(s).`;
        if (data.issues.length > 0) exitCode = 2;
      }
    } else if (commandArgs[0] === 'query') {
      command = 'query';
      if (!commandArgs[1]) {
        throw new RepoContextError('query requires an expression.', { code: 'ARGUMENT_REQUIRED' });
      }
      data = await queryKnowledge(context, commandArgs[1], globalOptions.knowledge);
      text = `${data.values.length} result(s).`;
    } else if (commandArgs[0] === 'search') {
      const query = commandArgs[1];
      if (!query) {
        throw new RepoContextError('search requires a query.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'search';
      data = await searchRepository(context, query, {
        profile: valueAfter(commandArgs, '--profile'),
        domain: valueAfter(commandArgs, '--domain'),
        files: commandArgs.includes('--files'),
        regex: commandArgs.includes('--regex'),
        rgCommand: commandArgs.includes('--rg-command'),
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', undefined),
      });
      text = `${data.confidence.toUpperCase()}: ${data.summary}`;
      estimate = true;
    } else if (commandArgs[0] === 'context') {
      const query = commandArgs[1];
      if (!query) {
        throw new RepoContextError('context requires a query.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'context';
      data = await createContextPack(context, query, {
        profile: valueAfter(commandArgs, '--profile'),
        strategy: valueAfter(commandArgs, '--strategy'),
        budget: positiveInteger(valueAfter(commandArgs, '--budget'), '--budget', 800),
        window: nonNegativeInteger(valueAfter(commandArgs, '--window'), '--window', 3),
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', undefined),
        semantic: commandArgs.includes('--semantic') ? true : undefined,
      });
      text = `${data.confidence.toUpperCase()}: ${data.summary}`;
      estimate = true;
    } else if (commandArgs[0] === 'calibrate') {
      command = 'calibrate';
      data = await calibrateRepository(context, {
        ifStale: commandArgs.includes('--if-stale'),
        maximumAgeHours: positiveInteger(
          valueAfter(commandArgs, '--max-age-hours'),
          '--max-age-hours',
          context.config.calibration.maximumAgeHours,
        ),
        maximumCases: positiveInteger(
          valueAfter(commandArgs, '--max-cases'),
          '--max-cases',
          context.config.calibration.maximumCases,
        ),
      });
      text =
        data.status === 'adopted'
          ? `Calibration adopted after evaluating ${data.metrics.policiesEvaluated} policies.`
          : data.status === 'unchanged'
            ? 'Existing calibration is still fresh.'
            : 'Calibration did not clear validation thresholds; using the safe default.';
    } else if (
      commandArgs[0] === 'cache' &&
      commandArgs[1] === 'semantic' &&
      commandArgs[2] === 'clean'
    ) {
      command = 'cache semantic clean';
      data = await clearSemanticContextCache(context);
      text =
        data.status === 'removed'
          ? 'Semantic context cache removed.'
          : 'Semantic context cache was already absent.';
    } else if (commandArgs[0] === 'cache' && commandArgs[1] === 'clean') {
      command = 'cache clean';
      data = await clearCalibrationCache(context);
      text =
        data.status === 'removed'
          ? 'Calibration cache removed.'
          : 'Calibration cache was already absent.';
    } else if (commandArgs[0] === 'codex' && commandArgs[1] === 'guard') {
      if (!commandArgs.includes('--current')) {
        throw new RepoContextError('codex guard requires --current.', {
          code: 'CODEX_GUARD_CURRENT_REQUIRED',
        });
      }
      command = 'codex guard';
      data = await readCurrentCodexGuard({
        environment,
        codexHome: valueAfter(commandArgs, '--codex-home'),
        warningThresholds: {
          ...context.config.codex.guard.warning,
          ...thresholdOverrides(commandArgs, '--warning-threshold'),
        },
        criticalThresholds: {
          ...context.config.codex.guard.critical,
          ...thresholdOverrides(commandArgs, '--critical-threshold'),
        },
      });
      text = formatCodexGuard(data);
    } else if (commandArgs[0] === 'codex' && commandArgs[1] === 'usage') {
      command = 'codex usage';
      data = await analyzeCodexTokenUsage({
        days: positiveInteger(valueAfter(commandArgs, '--days'), '--days', 7),
        endDate: valueAfter(commandArgs, '--date'),
        timeZone: valueAfter(commandArgs, '--timezone'),
        codexHome: valueAfter(commandArgs, '--codex-home') ?? environment.CODEX_HOME?.trim(),
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', 10),
      });
      text = formatCodexTokenUsage(data, {
        explain: commandArgs.includes('--explain'),
      });
    } else if (commandArgs[0] === 'feedback' && commandArgs[1] === 'record') {
      command = 'feedback record';
      data = await recordCalibrationFeedback(
        context,
        valueAfter(commandArgs, '--query'),
        valuesAfter(commandArgs, '--useful'),
      );
      text =
        data.status === 'recorded'
          ? `Recorded ${data.usefulFiles} useful file(s) for local recalibration.`
          : 'Equivalent local feedback was already recorded.';
    } else if (commandArgs[0] === 'usage' && commandArgs[1] === 'summarize') {
      command = 'usage summarize';
      data = await summarizeRepositoryUsage(context, {
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', 20),
      });
      text = `Summarized ${data.totals.recordedEntries} local usage record(s).`;
    } else if (commandArgs[0] === 'worktree' && ['inspect', 'preflight'].includes(commandArgs[1])) {
      command = commandArgs[1] === 'preflight' ? 'worktree preflight' : 'worktree inspect';
      data = await inspectWorktree(context, { base: valueAfter(commandArgs, '--base') });
      if (commandArgs[1] === 'preflight') {
        data = {
          worktree: data,
          impact: await impactRepository(context, { changed: true, limit: 80 }),
        };
      }
      text =
        commandArgs[1] === 'preflight'
          ? `${data.worktree.counts.total} changed path(s); impact analysis ready.`
          : (data.summary ?? `${data.counts.total} changed path(s).`);
    } else if (commandArgs[0] === 'worktree' && commandArgs[1] === 'handoff') {
      command = 'worktree handoff';
      data = await createWorktreeHandoff(context, {
        base: valueAfter(commandArgs, '--base'),
        task: valueAfter(commandArgs, '--task'),
        scope: valueAfter(commandArgs, '--scope'),
      });
      text = data.summary;
    } else if (commandArgs[0] === 'verify') {
      command = 'verify';
      data = await runAffectedVerification(context, {
        changed: true,
        planOnly: commandArgs.includes('--plan'),
        failFast: commandArgs.includes('--fail-fast'),
      });
      text = data.executed
        ? `Verification ${data.status}: ${data.results.length} command(s).`
        : `Verification plan: ${data.commands.length} command(s).`;
      if (data.status === 'failed') exitCode = 2;
    } else if (commandArgs[0] === 'inspect' && commandArgs[1] === 'file') {
      if (!commandArgs[2]) {
        throw new RepoContextError('inspect file requires a path.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'inspect file';
      data = await inspectRepositoryFile(context, commandArgs[2]);
      text = `${data.confidence.toUpperCase()}: ${data.summary}`;
      estimate = true;
    } else if (commandArgs[0] === 'skill' && commandArgs[1] === 'print') {
      if (valueAfter(commandArgs, '--format') !== 'codex') {
        throw new RepoContextError('skill print requires --format codex.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'skill print';
      data = { format: 'codex', skill: codexSkill(context.config.commands.invocation) };
      text = data.skill;
    } else if (commandArgs[0] === 'skill' && commandArgs[1] === 'install') {
      if (valueAfter(commandArgs, '--format') !== 'codex' || !valueAfter(commandArgs, '--path')) {
        throw new RepoContextError(
          'skill install requires --format codex and --path <directory>.',
          { code: 'ARGUMENT_REQUIRED' },
        );
      }
      const directory = resolve(context.rootDirectory, valueAfter(commandArgs, '--path'));
      const destination = join(directory, 'repo-context', 'SKILL.md');
      await mkdir(join(directory, 'repo-context'), { recursive: true });
      try {
        await writeFile(destination, codexSkill(context.config.commands.invocation), {
          flag: commandArgs.includes('--force') ? 'w' : 'wx',
        });
      } catch (error) {
        if (error?.code === 'EEXIST') {
          throw new RepoContextError(
            `Skill already exists at ${destination}; use --force to replace it.`,
            {
              code: 'SKILL_EXISTS',
              data: { destination },
            },
          );
        }
        throw error;
      }
      command = 'skill install';
      data = { format: 'codex', destination };
      text = `Installed Codex skill at ${destination}`;
    } else if (commandArgs[0] === 'impact') {
      command = 'impact';
      const files = positionalArgs(commandArgs.slice(1), new Set(['--domain', '--limit']));
      const changed = commandArgs.includes('--changed');
      const domainId = valueAfter(commandArgs, '--domain');
      if (!changed && !domainId && files.length === 0) {
        throw new RepoContextError('impact requires files, --changed, or --domain.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      const result = await impactRepository(context, {
        changed,
        domainId,
        files,
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', 80),
      });
      data = summary ? compactDiscoveryResult(result) : result;
      text = formatDiscoveryResult(result);
      estimate = true;
    } else if (commandArgs[0] === 'test' && commandArgs[1] === 'affected') {
      command = 'test affected';
      const files = positionalArgs(commandArgs.slice(2), new Set(['--domain', '--limit']));
      const domainId = valueAfter(commandArgs, '--domain');
      const changed = commandArgs.includes('--changed') || (files.length === 0 && !domainId);
      const result = await impactRepository(context, {
        command,
        changed,
        domainId,
        files,
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', 80),
      });
      data = summary ? compactDiscoveryResult(result) : result;
      text = formatDiscoveryResult(result);
      estimate = true;
    } else if (commandArgs[0] === 'map' && commandArgs[1] === 'inspect') {
      command = 'map inspect';
      if (!commandArgs[2]) {
        throw new RepoContextError('map inspect requires a domain.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      data = await inspectRepoMapDomain(context, commandArgs[2]);
      text = `${data.confidence.toUpperCase()}: ${data.domain.id}`;
    } else if (
      (commandArgs[0] === 'map' && commandArgs[1] === 'check') ||
      (commandArgs[0] === 'repo' && commandArgs[1] === 'map' && commandArgs[2] === 'check')
    ) {
      command = 'map check';
      data = await inspectRepoMap(context);
      const traces = await validateContextTraces(context);
      data.context = { files: traces.files.length, issues: traces.issues };
      if (!traces.ok) {
        data.ok = false;
        data.issues.push(...traces.issues);
      }
      if (commandArgs.includes('--record-diagnostics')) {
        data.diagnostics = await recordDiagnostics(context, command, data.issues);
      }
      text = data.ok
        ? `Repository map valid: ${data.domains} domains, ${data.landmarks} landmarks.`
        : `Repository map invalid: ${data.issues.length} issue(s).`;
      if (!data.ok) exitCode = 2;
    } else if (commandArgs[0] === 'diagnostics' && commandArgs[1] === 'list') {
      command = 'diagnostics list';
      data = {
        path: context.config.diagnostics.artifactPath,
        records: await listDiagnostics(context, {
          limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', 500),
        }),
      };
      text = `Loaded ${data.records.length} diagnostic record(s).`;
    } else if (commandArgs[0] === 'diagnostics' && commandArgs[1] === 'summarize') {
      command = 'diagnostics summarize';
      data = await summarizeDiagnostics(context);
      text = `Summarized ${data.records} diagnostic record(s).`;
    } else if (commandArgs[0] === 'release') {
      command = 'release';
      data = await createReleaseChangeset(context, commandArgs[1]);
      text = `Created ${data.releaseType} release changeset for ${data.package}.`;
    } else if (
      (commandArgs[0] === 'map' && commandArgs[1] === 'etch') ||
      (commandArgs[0] === 'repo' && commandArgs[1] === 'map' && commandArgs[2] === 'etch')
    ) {
      command = 'map etch';
      data = await compileRepoMap(context);
      text = `Compiled repository graph with ${data.traces} trace(s).`;
    } else if (commandArgs[0] === 'bench' && commandArgs[1] === 'suite') {
      const suitePath = valueAfter(commandArgs, '--suite');
      if (!suitePath) {
        throw new RepoContextError('bench suite requires --suite <path>.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'bench suite';
      data = await runEvaluationSuite(resolve(context.rootDirectory, suitePath), {
        budget: positiveInteger(valueAfter(commandArgs, '--budget'), '--budget', 800),
        window: nonNegativeInteger(valueAfter(commandArgs, '--window'), '--window', 3),
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', undefined),
        baselineFiles: positiveInteger(
          valueAfter(commandArgs, '--baseline-files'),
          '--baseline-files',
          5,
        ),
        allowDirty: commandArgs.includes('--allow-dirty'),
      });
      text = data.decision.winner
        ? `Evaluation suite complete: ${data.decision.winner} is eligible.`
        : `Evaluation suite complete: no eligible strategy across ${data.totals.cases} cases.`;
      estimate = true;
    } else if (commandArgs[0] === 'bench' && commandArgs[1] === 'falsify') {
      const suitePath = valueAfter(commandArgs, '--suite');
      if (!suitePath) {
        throw new RepoContextError('bench falsify requires --suite <path>.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'bench falsify';
      data = await runFalsificationSuite(resolve(context.rootDirectory, suitePath), {
        maximumCases: positiveInteger(valueAfter(commandArgs, '--max-cases'), '--max-cases', 40),
        budget: positiveInteger(valueAfter(commandArgs, '--budget'), '--budget', 800),
        window: nonNegativeInteger(valueAfter(commandArgs, '--window'), '--window', 3),
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', undefined),
        baselineFiles: positiveInteger(
          valueAfter(commandArgs, '--baseline-files'),
          '--baseline-files',
          5,
        ),
        allowDirty: commandArgs.includes('--allow-dirty'),
      });
      if (commandArgs.includes('--record-evidence')) {
        const artifactName = `falsification-${data.evidence.runFingerprint}.json`;
        const configuredDirectory = context.config.benchmark.artifactDirectory;
        const artifactDirectory = resolve(context.rootDirectory, configuredDirectory);
        const artifactPath = join(artifactDirectory, artifactName);
        data.evidence.artifactPath = join(configuredDirectory, artifactName);
        await mkdir(artifactDirectory, { recursive: true });
        await writeFile(artifactPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      }
      text = 'Calibration falsification verdict: ' + data.verdict + '.';
      estimate = true;
    } else if (commandArgs[0] === 'bench' && commandArgs[1] === 'ab') {
      const query = commandArgs[2];
      if (!query) {
        throw new RepoContextError('bench ab requires a query.', {
          code: 'ARGUMENT_REQUIRED',
        });
      }
      command = 'bench ab';
      data = await benchmarkContextPack(context, query, {
        profile: valueAfter(commandArgs, '--profile'),
        budget: positiveInteger(valueAfter(commandArgs, '--budget'), '--budget', 800),
        window: nonNegativeInteger(valueAfter(commandArgs, '--window'), '--window', 3),
        limit: positiveInteger(valueAfter(commandArgs, '--limit'), '--limit', undefined),
        baselineFiles: positiveInteger(
          valueAfter(commandArgs, '--baseline-files'),
          '--baseline-files',
          5,
        ),
        expectedPaths: valuesAfter(commandArgs, '--expect'),
        allowDirty: commandArgs.includes('--allow-dirty'),
      });
      text = `A/B context benchmark complete: ${data.comparison.estimatedTokensSaved} estimated tokens saved.`;
      estimate = true;
    } else if (commandArgs[0] === 'bench') {
      command = 'bench';
      data = await benchmarkRepositoryQueries(context, {
        runs: positiveInteger(valueAfter(commandArgs, '--runs'), '--runs', 8),
        warmup: positiveInteger(valueAfter(commandArgs, '--warmup'), '--warmup', 2),
        recordBaseline: commandArgs.includes('--record-baseline'),
      });
      text = `Repository query benchmark complete: ${data.totals.estimatedTokensSaved} estimated tokens saved.`;
    } else {
      throw new RepoContextError(`Unknown command "${commandArgs.join(' ')}".`, {
        code: 'COMMAND_UNKNOWN',
      });
    }
    if (json || summary) {
      const envelope = {
        schemaVersion: 1,
        ok: true,
        status: 'ok',
        command,
        data,
      };
      if (measureSavings) {
        envelope.savingsEstimate = await measureRepositorySavings(context, envelope);
        if (recordUsage) {
          const artifactPath = await recordRepositorySavings(context, {
            command,
            source: data.source ?? null,
            requestTokens: countReferenceTokens(commandArgs.join(' ')),
            responseTokens: countReferenceTokens(JSON.stringify(envelope)),
            referenceTokens: data.budget?.referenceTokens ?? 0,
            selectedFiles: data.snippets?.length ?? 0,
            discoveredFiles: data.coverage?.matchedFiles ?? 0,
            selectedPaths: data.snippets?.map(({ path }) => path) ?? [],
            cacheHit: Boolean(data.cacheHit),
            savingsEstimate: envelope.savingsEstimate,
          });
          envelope.savingsEstimate.artifactPath = artifactPath;
        }
      }
      const spacing = summary || mcp ? undefined : 2;
      io.stdout.write(
        `${
          estimate
            ? jsonWithTokenEstimate(envelope, spacing)
            : JSON.stringify(envelope, null, spacing)
        }\n`,
      );
    } else {
      io.stdout.write(`${text}\n`);
    }
    return exitCode;
  } catch (error) {
    const normalized =
      error instanceof RepoContextError
        ? error
        : new RepoContextError(error instanceof Error ? error.message : String(error), {
            code: 'UNEXPECTED_ERROR',
          });
    io.stderr.write(
      `${JSON.stringify(
        {
          schemaVersion: 1,
          ok: false,
          status: 'error',
          command:
            args
              .filter((value) => !value.startsWith('--'))
              .slice(0, 2)
              .join(' ') || null,
          error: {
            code: normalized.code,
            message: normalized.message,
            ...(normalized.data === undefined ? {} : { data: normalized.data }),
          },
        },
        null,
        (parsedArgs?.globalOptions.mcp ?? args.includes('--mcp')) ? undefined : 2,
      )}\n`,
    );
    return 1;
  }
};
