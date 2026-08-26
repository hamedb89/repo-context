import { isAbsolute, normalize, relative } from 'node:path';

import { RepoContextError } from './errors.js';

const invalid = (name, message) =>
  new RepoContextError(`${name} ${message}.`, { code: 'VALUE_INVALID' });

export const identifier = (value, name = 'Identifier') => {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw invalid(name, 'must be a non-empty string without NUL characters');
  }
  return value.trim();
};

export const repoRelativePath = (value, name = 'Path') => {
  const path = identifier(value, name);
  const normalized = normalize(path).replace(/^\.\//, '').replace(/\\/g, '/').replace(/\/$/, '');
  if (isAbsolute(path) || normalized === '..' || normalized.startsWith('../')) {
    throw invalid(name, 'must remain relative to the repository root');
  }
  return normalized;
};

export const absolutePath = (value, name = 'Path') => {
  const path = identifier(value, name);
  if (!isAbsolute(path)) throw invalid(name, 'must be absolute');
  return path;
};

export const shellCommand = (value, name = 'Command') => {
  const command = identifier(value, name);
  if (command.includes('\n') || command.includes('\r')) {
    throw invalid(name, 'must not contain line breaks');
  }
  return command;
};

export const fingerprint = (value, name = 'Fingerprint') => {
  const result = identifier(value, name);
  if (!/^[a-f0-9]{16,64}$/.test(result)) {
    throw invalid(name, 'must be 16 to 64 lowercase hexadecimal characters');
  }
  return result;
};

export const isWithinRepository = (root, candidate) => {
  const path = relative(root, candidate);
  return path !== '..' && !path.startsWith('../') && !isAbsolute(path);
};
