import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';

import { RepoContextError } from './errors.js';
import { discoverWorkspaceBoundaries, readRepoMap } from './repo-map.js';

const relativePath = (context, value) => {
  const path = isAbsolute(value)
    ? relative(context.rootDirectory, value)
    : value.replace(/^\.\//, '');
  if (!path || path === '..' || path.startsWith('../') || isAbsolute(path)) {
    throw new RepoContextError(`Context path must be inside the repository root: "${value}".`, {
      code: 'FILE_OUTSIDE_REPOSITORY',
      data: { path: value },
    });
  }
  return path;
};

const traceBase = (context, path) => {
  const name = context.config.context.traceName;
  return path.endsWith(`/${name}`) ? path.slice(0, -name.length - 1) : '';
};

const readTrace = async (context, path) => {
  try {
    return JSON.parse(await readFile(resolve(context.rootDirectory, path), 'utf8'));
  } catch (error) {
    throw new RepoContextError(`Unable to read context trace at ${path}.`, {
      code: 'CONTEXT_TRACE_INVALID',
      data: { path, cause: error instanceof Error ? error.message : String(error) },
    });
  }
};

const candidatePaths = async (context, boundaries) => {
  const paths = new Set();
  const traceName = context.config.context.traceName;
  const directPaths = [traceName, ...boundaries.map((boundary) => `${boundary.path}/${traceName}`)];
  const readablePaths = await Promise.all(
    [...new Set(directPaths)].map(async (path) => {
      try {
        await readFile(resolve(context.rootDirectory, path));
        return path;
      } catch {
        return null;
      }
    }),
  );
  readablePaths.filter(Boolean).forEach((path) => paths.add(path));
  // Nested traces are useful for feature directories inside a fat app.
  await Promise.all(
    context.config.workspace.roots.map(async (root) => {
      const absolute = resolve(context.rootDirectory, root);
      const walk = async (directory) => {
        let entries;
        try {
          entries = await readdir(directory, { withFileTypes: true });
        } catch {
          return;
        }
        await Promise.all(
          entries.map(async (entry) => {
            if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.f')
              return;
            const path = resolve(directory, entry.name);
            if (entry.isDirectory()) await walk(path);
            else if (entry.name === traceName) paths.add(relative(context.rootDirectory, path));
          }),
        );
      };
      await walk(absolute);
    }),
  );
  return [...paths].sort();
};

export const harvestContextTraces = async (context) => {
  const boundaries = await discoverWorkspaceBoundaries(context);
  const paths = await candidatePaths(context, boundaries);
  const traces = await Promise.all(
    paths.map(async (path) => ({ path, trace: await readTrace(context, path) })),
  );
  return { files: traces, boundaries };
};

export const validateContextTraces = async (context, harvested = null, map = null) => {
  const resolvedMap = map ?? (await readRepoMap(context));
  const result = harvested ?? (await harvestContextTraces(context));
  const domains = new Set(resolvedMap.domains.map(({ id }) => id));
  const boundaryByPath = new Map(result.boundaries.map(({ path }) => [path, path]));
  const issues = [];
  for (const { path, trace } of result.files) {
    if (!trace || typeof trace !== 'object' || Array.isArray(trace)) {
      issues.push({ code: 'CONTEXT_TRACE_INVALID', path, message: 'Trace must be a JSON object.' });
      continue;
    }
    if (
      trace.domain !== undefined &&
      (typeof trace.domain !== 'string' || !domains.has(trace.domain))
    ) {
      issues.push({
        code: 'CONTEXT_TAXONOMY_INVALID',
        path,
        message: `Unknown trace domain "${trace.domain}".`,
      });
    }
    const traceName = context.config.context.traceName;
    const boundary = path.endsWith(`/${traceName}`) ? path.slice(0, -traceName.length - 1) : '';
    if (context.config.context.required && boundary && !boundaryByPath.has(boundary)) {
      issues.push({
        code: 'UNMAPPED_BOUNDARY',
        path: boundary,
        message: `Trace is attached to unknown boundary "${boundary}".`,
      });
    }
    if (
      trace.concepts !== undefined &&
      (typeof trace.concepts !== 'object' ||
        Array.isArray(trace.concepts) ||
        trace.concepts === null)
    ) {
      issues.push({
        code: 'CONTEXT_TRACE_INVALID',
        path,
        message: 'Trace concepts must be an object.',
      });
    } else {
      for (const [id, target] of Object.entries(trace.concepts ?? {})) {
        if (typeof target !== 'string' || !target) {
          issues.push({
            code: 'CONTEXT_TRACE_INVALID',
            path,
            message: `Concept "${id}" must point to a file.`,
          });
          continue;
        }
        const targetPath = relativePath(
          context,
          resolve(context.rootDirectory, traceBase(context, path), target),
        );
        try {
          await readFile(resolve(context.rootDirectory, targetPath));
        } catch {
          issues.push({
            code: 'MISSING_CONCEPT_PATH',
            path: targetPath,
            message: `Concept "${id}" references missing path "${targetPath}".`,
          });
        }
      }
    }
  }
  if (context.config.context.required) {
    for (const boundary of result.boundaries) {
      if (
        !result.files.some(
          ({ path }) => path === `${boundary.path}/${context.config.context.traceName}`,
        )
      ) {
        issues.push({
          code: 'UNMAPPED_BOUNDARY',
          path: boundary.path,
          message: `Workspace boundary "${boundary.path}" has no ${context.config.context.traceName}.`,
        });
      }
    }
  }
  return { ...result, issues, ok: issues.length === 0 };
};

export const compileRepoMap = async (context) => {
  const map = await readRepoMap(context);
  const validation = await validateContextTraces(context, null, map);
  if (!validation.ok) {
    throw new RepoContextError('Context traces failed validation.', {
      code: 'CONTEXT_VALIDATION_FAILED',
      data: { issues: validation.issues },
    });
  }
  const traces = validation.files.map(({ path, trace }) => ({
    path,
    domain: trace.domain ?? null,
    responsibility: trace.responsibility ?? null,
    concepts: Object.entries(trace.concepts ?? {})
      .map(([id, target]) => ({
        id,
        path: relativePath(
          context,
          resolve(context.rootDirectory, traceBase(context, path), target),
        ),
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    invariants: Array.isArray(trace.invariants) ? [...trace.invariants].sort() : [],
    tags: Array.isArray(trace.tags) ? [...trace.tags].sort() : [],
  }));
  const graph = {
    schemaVersion: 1,
    source: { mapPath: context.config.mapPath, traceFiles: traces.map(({ path }) => path) },
    domains: map.domains.map(({ id, description, boundaries, dependsOn }) => ({
      id,
      description,
      boundaries,
      dependsOn,
    })),
    workspaces: map.workspaces.map(({ id, path, domain, dependsOn }) => ({
      id,
      path,
      domain,
      dependsOn,
    })),
    concepts: [...(map.concepts ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
    traces,
    relations: [
      ...map.domains.flatMap((domain) =>
        domain.dependsOn.map((dependency) => ({
          from: `domain:${domain.id}`,
          relation: 'depends-on',
          to: `domain:${dependency}`,
        })),
      ),
      ...map.workspaces.flatMap((workspace) =>
        workspace.dependsOn.map((dependency) => ({
          from: `workspace:${workspace.id}`,
          relation: 'depends-on',
          to: `workspace:${dependency}`,
        })),
      ),
      ...traces.flatMap((trace) =>
        trace.concepts.map(({ id, path }) => ({
          from: `trace:${trace.path}`,
          relation: 'anchors',
          to: `concept:${id}`,
          path,
        })),
      ),
    ].sort((a, b) => `${a.from}:${a.to}`.localeCompare(`${b.from}:${b.to}`)),
  };
  const canonical = JSON.stringify(graph);
  graph.fingerprint = createHash('sha256').update(canonical).digest('hex').slice(0, 16);
  const artifactPath = relativePath(context, context.config.context.artifactPath);
  const outputPath = resolve(context.rootDirectory, artifactPath);
  await mkdir(resolve(outputPath, '..'), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(graph, null, 2)}\n`);
  return { path: artifactPath, fingerprint: graph.fingerprint, traces: traces.length, graph };
};
