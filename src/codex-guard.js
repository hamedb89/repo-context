import { createReadStream } from 'node:fs'
import { createInterface } from 'node:readline'

import {
  codexFilenameDate,
  codexMessageText,
  codexRootThreadId,
  isCodexContinuationPrompt,
  isCodexReviewSession,
  isCodexToolCall,
  isCodexToolOutput,
  isInjectedCodexPrompt,
  listCodexSessionFiles,
  parseCodexTelemetryRow,
  readCodexSessionMetadata,
  resolveCodexHome,
} from './codex-telemetry.js'
import { RepoContextError } from './errors.js'

export const codexGuardThresholds = Object.freeze({
  warning: Object.freeze({
    rawTokens: 25_000_000,
    cachedReplayRawTokens: 10_000_000,
    cachedInputPercent: 90,
    userTurns: 20,
    toolCalls: 150,
    shortContinuations: 3,
    largePrompts: 1,
    ambientUiPrompts: 1,
    contextCompactions: 1,
    reviewTurns: 20,
    largeToolOutputs: 3,
    maximumToolOutputCharacters: 100_000,
  }),
  critical: Object.freeze({
    rawTokens: 50_000_000,
    cachedReplayRawTokens: 50_000_000,
    cachedInputPercent: 90,
    userTurns: 40,
    toolCalls: 300,
    shortContinuations: 8,
    largePrompts: 2,
    ambientUiPrompts: Number.MAX_SAFE_INTEGER,
    contextCompactions: 3,
    reviewTurns: 80,
    largeToolOutputs: Number.MAX_SAFE_INTEGER,
    maximumToolOutputCharacters: 500_000,
  }),
})

const guardThresholdNames = Object.keys(codexGuardThresholds.warning)

const resolvedThresholds = (options) => {
  const warningOverrides = options.warningThresholds ?? {}
  const criticalOverrides = options.criticalThresholds ?? {}
  for (const [severity, overrides] of [
    ['warning', warningOverrides],
    ['critical', criticalOverrides],
  ]) {
    const unknown = Object.keys(overrides).find(
      (name) => !guardThresholdNames.includes(name),
    )
    if (unknown) {
      throw new RepoContextError(
        `Unknown Codex guard ${severity} threshold "${unknown}".`,
        {
          code: 'CODEX_GUARD_THRESHOLD_INVALID',
          data: { severity, threshold: unknown },
        },
      )
    }
  }
  const warning = {
    ...codexGuardThresholds.warning,
    ...warningOverrides,
  }
  const critical = {
    ...codexGuardThresholds.critical,
    ...criticalOverrides,
  }
  for (const name of guardThresholdNames) {
    for (const [severity, thresholds] of [
      ['warning', warning],
      ['critical', critical],
    ]) {
      const value = thresholds[name]
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new RepoContextError(
          `Codex guard ${severity} threshold "${name}" must be a positive safe integer.`,
          {
            code: 'CODEX_GUARD_THRESHOLD_INVALID',
            data: { severity, threshold: name, value },
          },
        )
      }
    }
    if (warning[name] > critical[name]) {
      throw new RepoContextError(
        `Codex guard warning threshold "${name}" cannot exceed its critical threshold.`,
        {
          code: 'CODEX_GUARD_THRESHOLD_INVALID',
          data: {
            threshold: name,
            warning: warning[name],
            critical: critical[name],
          },
        },
      )
    }
  }
  return { warning, critical }
}

const emptyUsage = () => ({
  input_tokens: 0,
  cached_input_tokens: 0,
  output_tokens: 0,
  reasoning_output_tokens: 0,
  total_tokens: 0,
})

const telemetryLineRelevant = (line) => [
  '"type":"task_started"',
  '"type":"function_call"',
  '"type":"custom_tool_call"',
  '"type":"local_shell_call"',
  '"type":"mcp_tool_call"',
  '"type":"function_call_output"',
  '"type":"custom_tool_call_output"',
  '"type":"local_shell_call_output"',
  '"type":"mcp_tool_call_output"',
  '"type":"context_compaction"',
  '"type":"token_count"',
].some((type) => line.includes(type))
  || (
    line.includes('"type":"message"')
    && line.includes('"role":"user"')
  )

const analyzeSession = async (file, metadata) => {
  let usage = emptyUsage()
  let turns = 0
  let toolCalls = 0
  let contextCompactions = 0
  let largeToolOutputs = 0
  let maxToolOutputChars = 0
  const prompts = []

  const input = createReadStream(file, { encoding: 'utf8' })
  const lines = createInterface({ input, crlfDelay: Infinity })
  for await (const line of lines) {
    if (!telemetryLineRelevant(line)) continue
    const row = parseCodexTelemetryRow(line)
    const payload = row?.payload
    if (!payload) continue
    if (row.type === 'event_msg' && payload.type === 'task_started') {
      turns += 1
    }
    if (row.type === 'response_item' && isCodexToolCall(payload.type)) {
      toolCalls += 1
    }
    if (row.type === 'response_item' && isCodexToolOutput(payload.type)) {
      const characters = JSON.stringify(payload.output ?? '').length
      if (characters >= 20_000) largeToolOutputs += 1
      maxToolOutputChars = Math.max(maxToolOutputChars, characters)
    }
    if (
      metadata.thread_source !== 'subagent'
      && row.type === 'response_item'
      && payload.type === 'message'
      && payload.role === 'user'
    ) {
      const text = codexMessageText(payload)
      if (!isInjectedCodexPrompt(text)) {
        prompts.push({ timestamp: row.timestamp ?? '', text })
      }
    }
    if (
      row.type === 'response_item'
      && payload.type === 'context_compaction'
    ) {
      contextCompactions += 1
    }
    if (
      row.type === 'event_msg'
      && payload.type === 'token_count'
      && payload.info?.total_token_usage
    ) {
      usage = {
        ...emptyUsage(),
        ...payload.info.total_token_usage,
      }
    }
  }

  return {
    file,
    metadata,
    usage,
    turns,
    toolCalls,
    contextCompactions,
    largeToolOutputs,
    maxToolOutputChars,
    prompts,
  }
}

const severityFor = (value, warning, critical) => {
  if (value >= critical) return 'critical'
  if (value >= warning) return 'warning'
  return null
}

const strongestSeverity = (...severities) =>
  severities.includes('critical')
    ? 'critical'
    : severities.includes('warning')
      ? 'warning'
      : null

const roundedPercent = (part, total) =>
  total === 0 ? 0 : Math.round((part / total) * 1_000) / 10

const addThresholdSignal = (signals, options) => {
  const severity = severityFor(
    options.value,
    options.warning,
    options.critical,
  )
  if (severity) {
    signals.push({
      code: options.code,
      severity,
      message: options.message(severity),
    })
  }
}

const promptGuidance = (status, signals) => {
  if (status === 'ok') {
    return ['Keep this task bounded to one outcome and one final verification pass.']
  }
  const codes = new Set(signals.map(({ code }) => code))
  const guidance = [
    status === 'critical'
      ? 'Stop and produce a handoff of at most 15 lines, then start a fresh task with one implementation slice.'
      : 'Finish the current slice, produce a compact handoff, and continue in a fresh task.',
  ]
  if (codes.has('repeated_continuations')) {
    guidance.push('Replace "next" or "continue" with a bounded next-slice prompt containing scope, non-goals, acceptance, and a stop condition.')
  }
  if (codes.has('large_prompt')) {
    guidance.push('Separate planning from implementation: approve the plan, then start its first slice in a new task.')
  }
  if (codes.has('ambient_ui_context')) {
    guidance.push('Avoid appshots or ambient UI context when the written facts are sufficient.')
  }
  if (codes.has('tool_churn') || codes.has('large_tool_output')) {
    guidance.push('Batch discovery, cap command output, and run focused verification before one final broad check.')
  }
  return guidance.slice(0, 4)
}

const mainSessionFile = async (files, threadId) => {
  const fromFilename = files.find((file) => file.includes(threadId))
  if (fromFilename) return fromFilename
  for (const file of files) {
    const metadata = await readCodexSessionMetadata(file)
    if (
      metadata?.thread_source !== 'subagent'
      && codexRootThreadId(metadata) === threadId
    ) {
      return file
    }
  }
  return null
}

export const readCurrentCodexGuard = async (options = {}) => {
  const environment = options.environment ?? process.env
  const threadId = (options.threadId ?? environment.CODEX_THREAD_ID)?.trim()
  if (!threadId) {
    throw new RepoContextError(
      'CODEX_THREAD_ID is unavailable. Run this command from an active Codex task.',
      { code: 'CODEX_CURRENT_THREAD_UNAVAILABLE' },
    )
  }
  const thresholds = resolvedThresholds(options)
  const configuredCodexHome =
    options.codexHome ?? environment.CODEX_HOME?.trim()
  const codexHome = resolveCodexHome(configuredCodexHome || undefined)
  const allFiles = await listCodexSessionFiles(codexHome)
  const mainFile = await mainSessionFile(allFiles, threadId)
  if (!mainFile) {
    throw new RepoContextError(
      `Could not find local Codex telemetry for task ${threadId}.`,
      { code: 'CODEX_CURRENT_THREAD_NOT_FOUND' },
    )
  }

  const startedOn = codexFilenameDate(mainFile)
  const candidates = startedOn
    ? allFiles.filter((file) => {
        const date = codexFilenameDate(file)
        return date !== null && date >= startedOn
      })
    : allFiles
  const matching = []
  for (const file of candidates) {
    const metadata = await readCodexSessionMetadata(file)
    if (metadata && codexRootThreadId(metadata) === threadId) {
      matching.push({ file, metadata })
    }
  }
  const analyzed = await Promise.all(
    matching.map(({ file, metadata }) => analyzeSession(file, metadata)),
  )
  const sessionsById = new Map()
  for (const session of analyzed) {
    const id = session.metadata.id ?? session.file
    const existing = sessionsById.get(id)
    if (
      !existing
      || session.usage.total_tokens > existing.usage.total_tokens
    ) {
      sessionsById.set(id, session)
    }
  }
  const sessions = [...sessionsById.values()]
  const usage = sessions.reduce((sum, session) => ({
    input_tokens: sum.input_tokens + session.usage.input_tokens,
    cached_input_tokens:
      sum.cached_input_tokens + session.usage.cached_input_tokens,
    output_tokens: sum.output_tokens + session.usage.output_tokens,
    reasoning_output_tokens:
      sum.reasoning_output_tokens + session.usage.reasoning_output_tokens,
    total_tokens: sum.total_tokens + session.usage.total_tokens,
  }), emptyUsage())
  const userSessions = sessions.filter(
    ({ metadata }) => metadata.thread_source !== 'subagent',
  )
  const reviewSessions = sessions.filter(
    ({ metadata }) => isCodexReviewSession(metadata),
  )
  const prompts = userSessions
    .flatMap(({ prompts: sessionPrompts }) => sessionPrompts)
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp))
    .filter((prompt, index, all) =>
      index === 0
      || prompt.timestamp !== all[index - 1]?.timestamp
      || prompt.text !== all[index - 1]?.text
    )
  const userTurns = userSessions.reduce(
    (sum, session) => sum + session.turns,
    0,
  )
  const reviewTurns = reviewSessions.reduce(
    (sum, session) => sum + session.turns,
    0,
  )
  const toolCalls = sessions.reduce(
    (sum, session) => sum + session.toolCalls,
    0,
  )
  const contextCompactions = sessions.reduce(
    (sum, session) => sum + session.contextCompactions,
    0,
  )
  const largeToolOutputs = sessions.reduce(
    (sum, session) => sum + session.largeToolOutputs,
    0,
  )
  const maxToolOutputChars = sessions.reduce(
    (maximum, session) =>
      Math.max(maximum, session.maxToolOutputChars),
    0,
  )
  const shortContinuations = prompts.filter(
    ({ text }) => isCodexContinuationPrompt(text),
  ).length
  const largePrompts = prompts.filter(({ text }) => text.length >= 8_000).length
  const ambientUiPrompts = prompts.filter(({ text }) =>
    text.includes('<appshot')
    || text.includes('<in-app-browser-context')
  ).length
  const cachedInputPercent = roundedPercent(
    usage.cached_input_tokens,
    usage.input_tokens,
  )
  const { warning, critical } = thresholds
  const signals = []

  addThresholdSignal(signals, {
    value: usage.total_tokens,
    warning: warning.rawTokens,
    critical: critical.rawTokens,
    code: 'high_raw_tokens',
    message: () =>
      `This task has processed ${usage.total_tokens.toLocaleString('en-US')} raw tokens.`,
  })
  const cachedReplaySeverity =
    usage.total_tokens >= critical.cachedReplayRawTokens
      && cachedInputPercent >= critical.cachedInputPercent
      ? 'critical'
      : usage.total_tokens >= warning.cachedReplayRawTokens
        && cachedInputPercent >= warning.cachedInputPercent
        ? 'warning'
        : null
  if (cachedReplaySeverity) {
    signals.push({
      code: 'cached_context_replay',
      severity: cachedReplaySeverity,
      message: `${cachedInputPercent}% of input is cached context replay.`,
    })
  }
  addThresholdSignal(signals, {
    value: userTurns,
    warning: warning.userTurns,
    critical: critical.userTurns,
    code: 'long_thread',
    message: () => `This task has ${userTurns} user turns.`,
  })
  addThresholdSignal(signals, {
    value: toolCalls,
    warning: warning.toolCalls,
    critical: critical.toolCalls,
    code: 'tool_churn',
    message: () => `This task has made ${toolCalls} tool calls.`,
  })
  addThresholdSignal(signals, {
    value: shortContinuations,
    warning: warning.shortContinuations,
    critical: critical.shortContinuations,
    code: 'repeated_continuations',
    message: () =>
      `This task contains ${shortContinuations} short continuation prompts.`,
  })
  addThresholdSignal(signals, {
    value: largePrompts,
    warning: warning.largePrompts,
    critical: critical.largePrompts,
    code: 'large_prompt',
    message: () =>
      `${largePrompts} user prompt${largePrompts === 1 ? '' : 's'} exceeded about 2,000 estimated tokens.`,
  })
  addThresholdSignal(signals, {
    value: ambientUiPrompts,
    warning: warning.ambientUiPrompts,
    critical: critical.ambientUiPrompts,
    code: 'ambient_ui_context',
    message: () =>
      `${ambientUiPrompts} prompt${ambientUiPrompts === 1 ? '' : 's'} included appshot or ambient UI context.`,
  })
  addThresholdSignal(signals, {
    value: contextCompactions,
    warning: warning.contextCompactions,
    critical: critical.contextCompactions,
    code: 'context_compaction',
    message: () =>
      `This task has compacted context ${contextCompactions} time${contextCompactions === 1 ? '' : 's'}.`,
  })
  addThresholdSignal(signals, {
    value: reviewTurns,
    warning: warning.reviewTurns,
    critical: critical.reviewTurns,
    code: 'approval_churn',
    message: () => `Approval review added ${reviewTurns} turns.`,
  })
  const largeToolOutputSeverity = strongestSeverity(
    severityFor(
      largeToolOutputs,
      warning.largeToolOutputs,
      critical.largeToolOutputs,
    ),
    severityFor(
      maxToolOutputChars,
      warning.maximumToolOutputCharacters,
      critical.maximumToolOutputCharacters,
    ),
  )
  if (largeToolOutputSeverity) {
    signals.push({
      code: 'large_tool_output',
      severity: largeToolOutputSeverity,
      message: `${largeToolOutputs} tool outputs exceeded 20,000 characters; the largest was ${maxToolOutputChars.toLocaleString('en-US')}.`,
    })
  }

  const status = signals.some(({ severity }) => severity === 'critical')
    ? 'critical'
    : signals.length > 0
      ? 'warning'
      : 'ok'
  return {
    schemaVersion: 1,
    threadId,
    status,
    recommendation: status === 'critical'
      ? 'checkpoint_and_restart'
      : status === 'warning'
        ? 'checkpoint_soon'
        : 'continue',
    thresholds,
    usage: {
      rawTokens: usage.total_tokens,
      inputTokens: usage.input_tokens,
      cachedInputTokens: usage.cached_input_tokens,
      cachedInputPercent,
      uncachedInputTokens:
        usage.input_tokens - usage.cached_input_tokens,
      outputTokens: usage.output_tokens,
      reasoningOutputTokens: usage.reasoning_output_tokens,
    },
    activity: {
      sessions: sessions.length,
      userTurns,
      reviewTurns,
      toolCalls,
      userPrompts: prompts.length,
      shortContinuations,
      largePrompts,
      ambientUiPrompts,
      contextCompactions,
      largeToolOutputs,
      maxToolOutputChars,
    },
    signals,
    prompting: promptGuidance(status, signals),
  }
}

export const formatCodexGuard = (result) => {
  const lines = [
    `Codex context guard: ${result.status.toUpperCase()}`,
    `Task: ${result.threadId}`,
    `Raw tokens: ${result.usage.rawTokens.toLocaleString('en-US')}`,
    `Cached input: ${result.usage.cachedInputPercent}%`,
    `Turns: ${result.activity.userTurns} user, ${result.activity.reviewTurns} approval review`,
    `Tool calls: ${result.activity.toolCalls}`,
    `Recommendation: ${result.recommendation}`,
  ]
  if (result.signals.length > 0) {
    lines.push(
      'Why:',
      ...result.signals.map(
        ({ severity, message }) => `- ${severity}: ${message}`,
      ),
      'Prompting:',
      ...result.prompting.map((guidance) => `- ${guidance}`),
    )
  }
  return lines.join('\n')
}
