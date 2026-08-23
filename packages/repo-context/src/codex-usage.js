import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { createInterface } from 'node:readline';

import {
  codexMessageText,
  codexSessionKind,
  isCodexContinuationPrompt,
  isCodexToolCall,
  isInjectedCodexPrompt,
  listCodexSessionFiles,
  resolveCodexHome,
} from './codex-telemetry.js';
import { RepoContextError } from './errors.js';

const statKeys = [
  'inputTokens',
  'cachedInputTokens',
  'uncachedInputTokens',
  'outputTokens',
  'reasoningOutputTokens',
  'totalTokens',
  'turns',
  'toolCalls',
  'modelCalls',
  'userPrompts',
  'continuationPrompts',
  'largePrompts',
  'promptCharacters',
  'maximumPromptCharacters',
];

const emptyStats = () => Object.fromEntries(statKeys.map((key) => [key, 0]));

const addStats = (target, source) => {
  for (const key of statKeys) {
    if (key === 'maximumPromptCharacters') {
      target[key] = Math.max(target[key], source[key] ?? 0);
    } else {
      target[key] += source[key] ?? 0;
    }
  }
  return target;
};

const sumStats = (rows) => rows.reduce((total, row) => addStats(total, row), emptyStats());

const roundPercent = (value) => Math.round(value * 100) / 100;

const percentage = (part, whole) => (whole === 0 ? 0 : roundPercent((part / whole) * 100));

const withRatios = (stats, totalTokens) => ({
  ...stats,
  cacheHitPercent: percentage(stats.cachedInputTokens, stats.inputTokens),
  ...(totalTokens === undefined
    ? {}
    : { sharePercent: percentage(stats.totalTokens, totalTokens) }),
});

const dateFormatter = (timeZone) => {
  try {
    const formatter = new Intl.DateTimeFormat('en', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    formatter.format(new Date());
    return formatter;
  } catch {
    throw new RepoContextError(`Invalid time zone "${timeZone}".`, {
      code: 'ARGUMENT_INVALID',
    });
  }
};

const formatDate = (formatter, value) => {
  const parts = Object.fromEntries(
    formatter
      .formatToParts(value)
      .filter(({ type }) => type !== 'literal')
      .map(({ type, value: partValue }) => [type, partValue]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
};

const validDate = (value) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value ?? '')) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
};

const dateRange = (endDate, days) => {
  const end = new Date(`${endDate}T00:00:00.000Z`);
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(end);
    date.setUTCDate(date.getUTCDate() - (days - index - 1));
    return date.toISOString().slice(0, 10);
  });
};

const recentlyModifiedFiles = async (files, startDate) => {
  const threshold = Date.parse(`${startDate}T00:00:00.000Z`) - 36 * 60 * 60 * 1000;
  const selected = [];
  for (const file of files) {
    try {
      if ((await stat(file)).mtimeMs >= threshold) selected.push(file);
    } catch {
      // Let the stream surface a useful error if a discovered file cannot be inspected.
      selected.push(file);
    }
  }
  return selected;
};

const projectName = (cwd) =>
  typeof cwd === 'string' && cwd.length > 0 ? basename(cwd) : 'unknown';

const eventDate = (row, formatter) => {
  if (!row.timestamp) return null;
  const date = new Date(row.timestamp);
  return Number.isNaN(date.valueOf()) ? null : formatDate(formatter, date);
};

const tokenDelta = (current, previous) => {
  const delta = (key) => {
    const value = Number(current?.[key] ?? 0);
    const prior = Number(previous?.[key] ?? 0);
    return value >= prior ? value - prior : Math.max(value, 0);
  };
  const inputTokens = delta('input_tokens');
  const cachedInputTokens = delta('cached_input_tokens');
  return {
    ...emptyStats(),
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens: Math.max(inputTokens - cachedInputTokens, 0),
    outputTokens: delta('output_tokens'),
    reasoningOutputTokens: delta('reasoning_output_tokens'),
    totalTokens: delta('total_tokens'),
  };
};

const parseSession = async (file, includedDates, formatter) => {
  const daily = new Map();
  let metadata = null;
  let model = null;
  let effort = null;
  let previousUsage = null;
  let maximumObservedTokens = 0;
  let malformedRecords = 0;

  const statsFor = (date) => {
    const stats = daily.get(date) ?? emptyStats();
    daily.set(date, stats);
    return stats;
  };

  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  for await (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const relevant =
      trimmed.includes('"type":"session_meta"') ||
      trimmed.includes('"type":"turn_context"') ||
      trimmed.includes('"type":"token_count"') ||
      trimmed.includes('"type":"task_started"') ||
      trimmed.includes('"type":"function_call"') ||
      trimmed.includes('"type":"custom_tool_call"') ||
      trimmed.includes('"type":"local_shell_call"') ||
      trimmed.includes('"type":"mcp_tool_call"') ||
      (trimmed.includes('"type":"message"') && trimmed.includes('"role":"user"'));
    if (!relevant) {
      if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) malformedRecords += 1;
      continue;
    }
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      malformedRecords += 1;
      continue;
    }
    if (row.type === 'session_meta') metadata ??= row.payload;
    if (row.type === 'turn_context') {
      model ??= row.payload?.model ?? null;
      effort ??= row.payload?.effort ?? null;
    }

    const date = eventDate(row, formatter);
    if (includedDates.has(date)) {
      if (row.type === 'event_msg' && row.payload?.type === 'task_started') {
        statsFor(date).turns += 1;
      }
      if (row.type === 'response_item' && isCodexToolCall(row.payload?.type)) {
        statsFor(date).toolCalls += 1;
      }
      if (
        row.type === 'response_item' &&
        row.payload?.type === 'message' &&
        row.payload?.role === 'user'
      ) {
        const text = codexMessageText(row.payload);
        if (!isInjectedCodexPrompt(text)) {
          const stats = statsFor(date);
          stats.userPrompts += 1;
          stats.promptCharacters += text.length;
          stats.maximumPromptCharacters = Math.max(stats.maximumPromptCharacters, text.length);
          if (isCodexContinuationPrompt(text)) stats.continuationPrompts += 1;
          if (text.length >= 4_000) stats.largePrompts += 1;
        }
      }
    }

    if (
      row.type === 'event_msg' &&
      row.payload?.type === 'token_count' &&
      row.payload?.info?.total_token_usage
    ) {
      const current = row.payload.info.total_token_usage;
      const delta = tokenDelta(current, previousUsage);
      maximumObservedTokens = Math.max(maximumObservedTokens, Number(current.total_tokens ?? 0));
      if (includedDates.has(date)) {
        addStats(statsFor(date), delta);
        if (delta.totalTokens > 0) statsFor(date).modelCalls += 1;
      }
      previousUsage = current;
    }
  }

  if (!metadata) return { malformedRecords, session: null };
  const kind = codexSessionKind(metadata);
  if (kind !== 'user') {
    for (const stats of daily.values()) {
      stats.userPrompts = 0;
      stats.continuationPrompts = 0;
      stats.largePrompts = 0;
      stats.promptCharacters = 0;
      stats.maximumPromptCharacters = 0;
    }
  }
  const stats = sumStats(daily.values());
  if (stats.totalTokens === 0) return { malformedRecords, session: null };
  const id = metadata.id ?? metadata.session_id ?? basename(file, '.jsonl');
  return {
    malformedRecords,
    session: {
      id,
      taskId: metadata.session_id ?? metadata.parent_thread_id ?? id,
      kind,
      project: projectName(metadata.cwd),
      model: model ?? 'unknown',
      effort: effort ?? 'unknown',
      daily,
      stats,
      maximumObservedTokens,
    },
  };
};

const groupedBreakdown = (sessions, key, label, totalTokens) => {
  const groups = new Map();
  for (const session of sessions) {
    const value = session[key];
    const stats = groups.get(value) ?? emptyStats();
    addStats(stats, session.stats);
    groups.set(value, stats);
  }
  return [...groups.entries()]
    .map(([value, stats]) => ({
      [label]: value,
      ...withRatios(stats, totalTokens),
    }))
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens ||
        String(left[label]).localeCompare(String(right[label])),
    );
};

const taskBreakdown = (sessions, totalTokens) => {
  const tasks = new Map();
  for (const session of sessions) {
    const task = tasks.get(session.taskId) ?? {
      taskId: session.taskId,
      sessions: [],
      stats: emptyStats(),
    };
    task.sessions.push(session);
    addStats(task.stats, session.stats);
    tasks.set(session.taskId, task);
  }
  return [...tasks.values()]
    .map((task) => {
      const userSession = task.sessions.find(({ kind }) => kind === 'user') ?? task.sessions[0];
      const userTokens = sumStats(
        task.sessions.filter(({ kind }) => kind === 'user').map(({ stats }) => stats),
      ).totalTokens;
      const subagentTokens = task.stats.totalTokens - userTokens;
      const activeDates = [
        ...new Set(task.sessions.flatMap(({ daily }) => [...daily.keys()])),
      ].sort();
      return {
        taskId: task.taskId,
        project: userSession.project,
        model: userSession.model,
        effort: userSession.effort,
        sessionCount: task.sessions.length,
        activeDates,
        userTokens,
        subagentTokens,
        subagentSharePercent: percentage(subagentTokens, task.stats.totalTokens),
        continuationPromptPercent: percentage(
          task.stats.continuationPrompts,
          task.stats.userPrompts,
        ),
        ...withRatios(task.stats, totalTokens),
      };
    })
    .sort(
      (left, right) =>
        right.totalTokens - left.totalTokens || left.taskId.localeCompare(right.taskId),
    );
};

const usageSignals = (totals, tasks) => {
  const signals = [];
  const topTask = tasks[0];
  if (topTask?.sharePercent >= 25) {
    signals.push({
      code: 'TASK_CONCENTRATION',
      taskId: topTask.taskId,
      sharePercent: topTask.sharePercent,
      message: 'One task accounts for at least 25% of tokens in the selected range.',
      recommendation:
        'Inspect this task for repeated continuation, broad scope, or a missing handoff boundary.',
    });
  }
  const longRunning = tasks.find(
    (task) => task.activeDates.length >= 3 && task.totalTokens >= 100_000,
  );
  if (longRunning) {
    signals.push({
      code: 'LONG_RUNNING_TASK',
      taskId: longRunning.taskId,
      activeDays: longRunning.activeDates.length,
      message: 'A high-usage task spans at least three calendar days.',
      recommendation:
        'Start a fresh task from a compact handoff after each bounded implementation slice.',
    });
  }
  const repeatedContinuation = tasks.find((task) => task.continuationPrompts >= 3);
  if (repeatedContinuation) {
    signals.push({
      code: 'REPEATED_CONTINUATION',
      taskId: repeatedContinuation.taskId,
      count: repeatedContinuation.continuationPrompts,
      message: 'A task repeatedly used short continuation prompts such as next or continue.',
      recommendation:
        'Request a short handoff, then continue in a fresh task with only the next slice and its acceptance criteria.',
    });
  }
  const largePromptChain = tasks.find((task) => task.largePrompts > 0 && task.modelCalls > 1);
  if (largePromptChain) {
    signals.push({
      code: 'LARGE_PROMPT_CHAIN',
      taskId: largePromptChain.taskId,
      count: largePromptChain.largePrompts,
      maximumPromptCharacters: largePromptChain.maximumPromptCharacters,
      message: 'A large prompt remained in a task across multiple model calls.',
      recommendation:
        'Separate planning from implementation and divide the plan into independently executable task slices.',
    });
  }
  if (totals.inputTokens >= 100_000 && totals.cacheHitPercent < 50) {
    signals.push({
      code: 'LOW_CACHE_REUSE',
      cacheHitPercent: totals.cacheHitPercent,
      message: 'Fewer than half of input tokens were served from cache.',
      recommendation:
        'Keep stable instructions at the beginning and avoid repeatedly injecting large changing context.',
    });
  }
  const subagentTokens = tasks.reduce((total, task) => total + task.subagentTokens, 0);
  const subagentSharePercent = percentage(subagentTokens, totals.totalTokens);
  if (subagentSharePercent >= 50) {
    signals.push({
      code: 'SUBAGENT_DOMINANCE',
      sharePercent: subagentSharePercent,
      message: 'Subagents account for at least half of tokens in the selected range.',
      recommendation:
        'Use bounded delegation with compact outputs and avoid overlapping worker scopes.',
    });
  }
  return signals;
};

export const analyzeCodexTokenUsage = async (options = {}) => {
  const now = options.now ?? new Date();
  const days = options.days ?? 7;
  const limit = options.limit ?? 10;
  if (!Number.isInteger(days) || days < 1) {
    throw new RepoContextError('days must be a positive integer.', {
      code: 'ARGUMENT_INVALID',
    });
  }
  if (!Number.isInteger(limit) || limit < 1) {
    throw new RepoContextError('limit must be a positive integer.', {
      code: 'ARGUMENT_INVALID',
    });
  }
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC';
  const formatter = dateFormatter(timeZone);
  const endDate = options.endDate ?? formatDate(formatter, now);
  if (!validDate(endDate)) {
    throw new RepoContextError('date must use YYYY-MM-DD and be a real calendar date.', {
      code: 'ARGUMENT_INVALID',
    });
  }
  const dates = dateRange(endDate, days);
  const includedDates = new Set(dates);
  const codexHome = resolveCodexHome(options.codexHome);
  const discoveredFiles = await listCodexSessionFiles(codexHome);
  const files = await recentlyModifiedFiles(discoveredFiles, dates[0]);

  let malformedRecords = 0;
  const sessionsById = new Map();
  for (const file of files) {
    const parsed = await parseSession(file, includedDates, formatter);
    malformedRecords += parsed.malformedRecords;
    if (!parsed.session) continue;
    const existing = sessionsById.get(parsed.session.id);
    if (!existing || parsed.session.maximumObservedTokens > existing.maximumObservedTokens) {
      sessionsById.set(parsed.session.id, parsed.session);
    }
  }

  const sessions = [...sessionsById.values()];
  const totals = withRatios(sumStats(sessions.map(({ stats }) => stats)));
  const tasks = taskBreakdown(sessions, totals.totalTokens);
  const byDay = dates.map((date) => ({
    date,
    ...withRatios(
      sumStats(sessions.flatMap(({ daily }) => (daily.has(date) ? [daily.get(date)] : []))),
      totals.totalTokens,
    ),
  }));
  const subagentTokens = tasks.reduce((total, task) => total + task.subagentTokens, 0);
  const summarizedTotals = {
    ...totals,
    taskCount: tasks.length,
    sessionCount: sessions.length,
    subagentTokens,
    subagentSharePercent: percentage(subagentTokens, totals.totalTokens),
    continuationPromptPercent: percentage(totals.continuationPrompts, totals.userPrompts),
  };

  return {
    schemaVersion: 1,
    source: 'codex-jsonl-token-count-events',
    generatedAt: now.toISOString(),
    range: {
      startDate: dates[0],
      endDate: dates.at(-1),
      days,
      timeZone,
    },
    coverage: {
      filesDiscovered: discoveredFiles.length,
      filesScanned: files.length,
      sessionsWithUsage: sessions.length,
      tasksWithUsage: tasks.length,
      malformedRecords,
    },
    privacy: {
      promptContentIncluded: false,
      fullPathsIncluded: false,
    },
    totals: summarizedTotals,
    byDay,
    byProject: groupedBreakdown(sessions, 'project', 'project', totals.totalTokens),
    byModel: groupedBreakdown(sessions, 'model', 'model', totals.totalTokens),
    byEffort: groupedBreakdown(sessions, 'effort', 'effort', totals.totalTokens),
    byWorkerKind: groupedBreakdown(sessions, 'kind', 'workerKind', totals.totalTokens),
    topTasks: tasks.slice(0, limit),
    signals: usageSignals(summarizedTotals, tasks),
  };
};

export const formatCodexTokenUsage = (usage, options = {}) => {
  const tokens = usage.totals.totalTokens.toLocaleString('en-US');
  if (usage.totals.totalTokens === 0) {
    return `No Codex token usage found from ${usage.range.startDate} to ${usage.range.endDate}.`;
  }
  const topTask = usage.topTasks[0];
  const top = topTask
    ? ` Top task ${topTask.taskId} used ${topTask.sharePercent}% (${topTask.project}).`
    : '';
  const summary = `Codex used ${tokens} tokens from ${usage.range.startDate} to ${usage.range.endDate}; ${usage.totals.cacheHitPercent}% of input was cached and ${usage.totals.subagentSharePercent}% came from subagents.${top}`;
  if (!options.explain || usage.signals.length === 0) return summary;
  return [
    summary,
    'Signals:',
    ...usage.signals.map((signal) => `- ${signal.message} ${signal.recommendation}`),
  ].join('\n');
};
