import { createCommandRunner } from './command-runner.js';
import { impactRepository } from './repo-discovery.js';

const maximumOutputCharacters = 2_000;

const compact = (value) => String(value ?? '').slice(-maximumOutputCharacters);

export const planAffectedVerification = async (context, options = {}) => {
  const impact = await impactRepository(context, {
    changed: options.changed ?? true,
    domainId: options.domainId,
    files: options.files ?? [],
    limit: options.limit ?? 80,
    command: 'test affected',
  });
  const commands = [
    ...new Set([...(impact.tests?.commands ?? []), ...(impact.generatedArtifacts ?? [])]),
  ];
  if (commands.length === 0 && context.config.commands.fallbackTest) {
    commands.push(context.config.commands.fallbackTest);
  }
  return {
    schemaVersion: 1,
    source: impact.source,
    commands,
    impact,
  };
};

export const runAffectedVerification = async (context, options = {}) => {
  const plan = await planAffectedVerification(context, options);
  if (options.planOnly) return { ...plan, executed: false, results: [] };
  const runCommand =
    options.commandRunner ??
    createCommandRunner({
      cwd: context.rootDirectory,
      maxBuffer: 5 * 1024 * 1024,
      stdoutLimit: maximumOutputCharacters,
      stderrLimit: maximumOutputCharacters,
    });
  const results = [];
  for (const command of plan.commands) {
    const startedAt = Date.now();
    try {
      const result = await runCommand(command);
      results.push({
        command,
        status: 'passed',
        durationMs: Date.now() - startedAt,
        stdout: compact(result.stdout),
        stderr: compact(result.stderr),
      });
    } catch (error) {
      results.push({
        command,
        status: 'failed',
        durationMs: Date.now() - startedAt,
        exitCode: error?.code ?? null,
        stdout: compact(error?.stdout),
        stderr: compact(error?.stderr ?? error?.message),
      });
      if (options.failFast) break;
    }
  }
  return {
    ...plan,
    executed: true,
    results,
    status: results.some(({ status }) => status === 'failed') ? 'failed' : 'passed',
  };
};
