import { access } from 'node:fs/promises';
import { resolve } from 'node:path';

import { RepoContextError } from '../errors.js';
import { workspaceGraph } from '../repo-map.js';
import { loadKnowledge } from './index.js';

const exists = async (context, path) => {
  try {
    await access(resolve(context.rootDirectory, path));
    return true;
  } catch {
    return false;
  }
};

const featureIndex = (features) => new Map(features.map((feature) => [feature.id, feature]));

const auditFeature = async (context, feature, featuresById, workspaceByPath) => {
  const issues = [];
  const includes = [];
  for (const reference of feature.includes) {
    const workspace = workspaceByPath.get(reference);
    const referenceExists = workspace ? true : await exists(context, reference);
    if (!workspace && !referenceExists) {
      issues.push({
        code: 'KG001',
        path: reference,
        message: `Feature "${feature.id}" includes unknown path or workspace "${reference}".`,
      });
    }
    includes.push({ reference, workspace: workspace?.id ?? null, exists: referenceExists });
  }
  for (const dependency of feature.dependsOn) {
    if (!featuresById.has(dependency)) {
      issues.push({
        code: 'KG002',
        path: feature.id,
        message: `Feature "${feature.id}" depends on unknown feature "${dependency}".`,
      });
    }
  }
  const verifiedBy = [];
  for (const verifier of feature.verifiedBy) {
    const verifierExists = await exists(context, verifier);
    if (!verifierExists) {
      issues.push({
        code: 'KG003',
        path: verifier,
        message: `Feature "${feature.id}" references missing verifier "${verifier}".`,
      });
    }
    verifiedBy.push({ path: verifier, exists: verifierExists });
  }
  return {
    id: feature.id,
    includes,
    dependsOn: feature.dependsOn,
    verifiedBy,
    confidence: issues.length === 0 ? 'verified' : 'stale',
    issues,
  };
};

export const auditKnowledge = async (context, configuredPath) => {
  const knowledge = await loadKnowledge(context, configuredPath);
  if (knowledge.features.length === 0 && knowledge.diagnostics.length === 0) {
    return {
      path: knowledge.path,
      status: 'empty',
      confidence: 'advisory',
      features: [],
      issues: [],
    };
  }
  const graph = await workspaceGraph(context);
  const workspaceByPath = new Map(graph.workspaces.map((workspace) => [workspace.path, workspace]));
  const featuresById = featureIndex(knowledge.features);
  const duplicateIds = new Set();
  const features = [];
  const issues = [...knowledge.diagnostics];
  for (const feature of knowledge.features) {
    if (duplicateIds.has(feature.id)) {
      issues.push({
        code: 'KG004',
        path: feature.id,
        message: `Feature "${feature.id}" is declared more than once.`,
      });
    }
    duplicateIds.add(feature.id);
    const result = await auditFeature(context, feature, featuresById, workspaceByPath);
    features.push(result);
    issues.push(...result.issues);
  }
  return {
    path: knowledge.path,
    status: issues.length === 0 ? 'verified' : 'stale',
    confidence: issues.length === 0 ? 'verified' : 'stale',
    features,
    issues,
  };
};

const queryParts = (expression) => {
  const match = /^feature\(["']([^"']+)["']\)\s*->\s*(packages|dependencies|tests)$/.exec(
    expression.trim(),
  );
  if (!match) {
    throw new RepoContextError('query supports feature("name") -> packages|dependencies|tests.', {
      code: 'KNOWLEDGE_QUERY_INVALID',
    });
  }
  return { featureId: match[1], projection: match[2] };
};

export const queryKnowledge = async (context, expression, configuredPath) => {
  const { featureId, projection } = queryParts(expression);
  const knowledge = await loadKnowledge(context, configuredPath);
  const feature = knowledge.features.find(({ id }) => id === featureId);
  if (!feature) {
    throw new RepoContextError(`Unknown knowledge feature "${featureId}".`, {
      code: 'KNOWLEDGE_FEATURE_UNKNOWN',
    });
  }
  if (projection === 'tests')
    return { expression, feature: featureId, projection, values: feature.verifiedBy };
  const graph = await workspaceGraph(context);
  const workspaceByPath = new Map(graph.workspaces.map((workspace) => [workspace.path, workspace]));
  const included = feature.includes.map((path) => workspaceByPath.get(path)).filter(Boolean);
  if (projection === 'packages') {
    return { expression, feature: featureId, projection, values: included.map(({ path }) => path) };
  }
  const includedIds = new Set(included.map(({ id }) => id));
  return {
    expression,
    feature: featureId,
    projection,
    values: [
      ...new Set([...feature.dependsOn, ...included.flatMap(({ dependencyIds }) => dependencyIds)]),
    ].filter((id) => !includedIds.has(id)),
  };
};
