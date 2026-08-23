import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

const jsonlFiles = async (directory) => {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const files = [];
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await jsonlFiles(path)));
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
      files.push(path);
    }
  }
  return files;
};

export const resolveCodexHome = (value) => resolve(value ?? join(homedir(), '.codex'));

export const listCodexSessionFiles = async (codexHome) => [
  ...(await jsonlFiles(join(codexHome, 'sessions'))),
  ...(await jsonlFiles(join(codexHome, 'archived_sessions'))),
];

export const codexFilenameDate = (file) => /rollout-(\d{4}-\d{2}-\d{2})T/.exec(file)?.[1] ?? null;

export const parseCodexTelemetryRow = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
};

export const readCodexSessionMetadata = async (file) => {
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const row = parseCodexTelemetryRow(line);
      return row?.type === 'session_meta' ? row.payload : null;
    }
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
};

export const codexRootThreadId = (metadata) =>
  metadata.session_id ?? metadata.parent_thread_id ?? metadata.id;

export const codexSessionKind = (metadata) => {
  if (metadata.thread_source === 'user') return 'user';
  if (metadata.source?.subagent?.other) {
    return `subagent:${metadata.source.subagent.other}`;
  }
  if (metadata.source?.subagent) return 'subagent:worker';
  return (
    metadata.thread_source ?? (typeof metadata.source === 'string' ? metadata.source : 'unknown')
  );
};

export const isCodexReviewSession = (metadata) =>
  metadata.thread_source === 'subagent' && metadata.source?.subagent?.other === 'guardian';

export const codexMessageText = (payload) =>
  (payload.content ?? [])
    .map((part) => part.text ?? part.input_text ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

export const isInjectedCodexPrompt = (text) =>
  [
    '',
    '<recommended_plugins>',
    '# AGENTS.md instructions',
    '<environment_context>',
    '<app-context>',
    'The following is the Codex agent history',
    '<codex_delegation>',
  ].some((prefix) => (prefix === '' ? !text : text.startsWith(prefix)));

export const isCodexContinuationPrompt = (text) =>
  /^(?:okay[\s,.…-]*)?(?:next|continue|go|what(?:'s| is) next)[\s.!?…-]*$/i.test(text);

export const isCodexToolCall = (payloadType) =>
  ['function_call', 'custom_tool_call', 'local_shell_call', 'mcp_tool_call'].includes(payloadType);

export const isCodexToolOutput = (payloadType) =>
  [
    'function_call_output',
    'custom_tool_call_output',
    'local_shell_call_output',
    'mcp_tool_call_output',
  ].includes(payloadType);
