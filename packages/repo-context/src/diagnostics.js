import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { repositorySourceState } from './repo-discovery.js';

const artifactPath = (context) =>
  resolve(context.rootDirectory, context.config.diagnostics.artifactPath);

const safeRecord = ({ command, source, issue }) => ({
  schemaVersion: 1,
  timestamp: new Date().toISOString(),
  command,
  code: issue.code,
  path: typeof issue.path === 'string' ? issue.path : null,
  sourceFingerprint: source.dirtyFingerprint,
  resolved: false,
});

export const recordDiagnostics = async (context, command, issues) => {
  const source = await repositorySourceState(context);
  const records = issues.map((issue) => safeRecord({ command, source, issue }));
  if (records.length === 0) return { path: context.config.diagnostics.artifactPath, recorded: 0 };
  const path = artifactPath(context);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, records.map((record) => `${JSON.stringify(record)}\n`).join(''), {
    mode: 0o600,
  });
  return { path: context.config.diagnostics.artifactPath, recorded: records.length };
};

export const listDiagnostics = async (context, options = {}) => {
  let content;
  try {
    content = await readFile(artifactPath(context), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const limit = options.limit ?? 500;
  return content
    .split('\n')
    .filter(Boolean)
    .slice(-limit)
    .flatMap((line) => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
};

export const summarizeDiagnostics = async (context) => {
  const records = await listDiagnostics(context);
  const byCode = {};
  const byBoundary = {};
  for (const record of records) {
    byCode[record.code] = (byCode[record.code] ?? 0) + 1;
    const boundary = record.path?.split('/').slice(0, -1).join('/') || '(repository)';
    byBoundary[boundary] = (byBoundary[boundary] ?? 0) + 1;
  }
  return {
    path: context.config.diagnostics.artifactPath,
    records: records.length,
    byCode: Object.fromEntries(Object.entries(byCode).sort()),
    byBoundary: Object.fromEntries(Object.entries(byBoundary).sort()),
  };
};
