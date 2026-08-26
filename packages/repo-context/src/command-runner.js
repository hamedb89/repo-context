import { exec } from 'node:child_process';
import { promisify } from 'node:util';

const execAsync = promisify(exec);
const defaultMaxBuffer = 5 * 1024 * 1024;

const boundOutput = (value, limit) => {
  if (value === undefined || value === null || limit === undefined) return value;
  return String(value).slice(-limit);
};

export const createCommandRunner = ({
  exec: execImplementation = execAsync,
  cwd,
  maxBuffer = defaultMaxBuffer,
  timeout,
  stdoutLimit = maxBuffer,
  stderrLimit = maxBuffer,
} = {}) => {
  if (typeof execImplementation !== 'function') {
    throw new TypeError('Command runner exec implementation must be a function.');
  }

  return async (command, options = {}) => {
    const execOptions = {
      ...(cwd === undefined && options.cwd === undefined ? {} : { cwd: options.cwd ?? cwd }),
      maxBuffer: options.maxBuffer ?? maxBuffer,
      ...(options.timeout === undefined && timeout === undefined
        ? {}
        : { timeout: options.timeout ?? timeout }),
    };
    const outputLimits = {
      stdout: options.stdoutLimit ?? stdoutLimit,
      stderr: options.stderrLimit ?? stderrLimit,
    };

    try {
      const result = await execImplementation(command, execOptions);
      return {
        ...result,
        stdout: boundOutput(result?.stdout, outputLimits.stdout),
        stderr: boundOutput(result?.stderr, outputLimits.stderr),
      };
    } catch (error) {
      if (error && typeof error === 'object') {
        error.stdout = boundOutput(error.stdout, outputLimits.stdout);
        error.stderr = boundOutput(error.stderr, outputLimits.stderr);
      }
      throw error;
    }
  };
};

export const runShellCommand = (command, options = {}) =>
  createCommandRunner(options)(command, options);
