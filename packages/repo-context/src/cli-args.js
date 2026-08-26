import { RepoContextError } from './errors.js';

const globalValueOptions = new Set(['--root', '--config', '--knowledge']);
const globalFlagOptions = new Set([
  '--json',
  '--mcp',
  '--summary',
  '--measure-savings',
  '--record-usage',
  '--no-input',
]);

// Keep this list explicit so a typo cannot silently become a positional argument.
const valuedOptions = new Set([
  ...globalValueOptions,
  '--domain',
  '--profile',
  '--limit',
  '--strategy',
  '--budget',
  '--window',
  '--max-age-hours',
  '--max-cases',
  '--codex-home',
  '--days',
  '--date',
  '--timezone',
  '--query',
  '--useful',
  '--base',
  '--task',
  '--scope',
  '--format',
  '--path',
  '--suite',
  '--baseline-files',
  '--expect',
  '--warning-threshold',
  '--critical-threshold',
  '--runs',
  '--warmup',
]);

const flagOptions = new Set([
  ...globalFlagOptions,
  '--files',
  '--regex',
  '--rg-command',
  '--semantic',
  '--if-stale',
  '--current',
  '--explain',
  '--record-diagnostics',
  '--changed',
  '--force',
  '--plan',
  '--fail-fast',
  '--allow-dirty',
  '--record-evidence',
  '--record-baseline',
  '--help',
  '-h',
]);

const globalKey = (option) =>
  ({
    '--json': 'json',
    '--mcp': 'mcp',
    '--summary': 'summary',
    '--measure-savings': 'measureSavings',
    '--record-usage': 'recordUsage',
    '--no-input': 'noInput',
  })[option] ?? option.slice(2);

const missingValue = (option) => {
  throw new RepoContextError(`${option} requires a value.`, { code: 'ARGUMENT_REQUIRED' });
};

export const parseCliArgs = (args) => {
  const commandArgs = [];
  const globalOptions = {};

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (!token.startsWith('--') && token !== '-h') {
      commandArgs.push(token);
      continue;
    }

    if (!flagOptions.has(token) && !valuedOptions.has(token)) {
      throw new RepoContextError(`Unknown option "${token}".`, { code: 'ARGUMENT_UNKNOWN' });
    }
    if (valuedOptions.has(token)) {
      const value = args[index + 1];
      if (value === undefined || value.startsWith('--') || value === '-h') missingValue(token);
      index += 1;
      if (globalValueOptions.has(token) && globalOptions[token.slice(2)] === undefined) {
        globalOptions[token.slice(2)] = value;
      } else commandArgs.push(token, value);
      continue;
    }
    if (globalFlagOptions.has(token)) globalOptions[globalKey(token)] = true;
    else commandArgs.push(token);
  }

  globalOptions.json = Boolean(globalOptions.json || globalOptions.mcp);
  return { commandArgs, globalOptions };
};
