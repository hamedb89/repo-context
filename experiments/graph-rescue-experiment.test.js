import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildWorkspaceGraphRescueFixture,
  defaultGraphRescueFixture,
  runGraphRescueExperiment,
} from './graph-rescue-experiment.js';

test('isolates useful typed closure from lexical and shuffled controls', () => {
  const result = runGraphRescueExperiment();

  assert.equal(result.outcome, 'survived-isolated-fixture');
  assert.equal(result.fixture.degreesMatched, true);
  assert.equal(result.dsl.engine, 'typed-context-algebra-v1');
  assert.equal(result.dsl.sameProgramForRealAndPlaceboGraphs, true);
  assert.deepEqual(
    result.dsl.program.bindings.map(({ op }) => op),
    ['entities', 'closure', 'induced', 'union'],
  );
  assert.equal(result.arms.typedClosure.complete, true);
  assert.equal(result.arms.typedClosure.nonSeedRequiredRecall, 1);
  assert.ok(
    result.arms.typedClosure.nonSeedRequiredRecall > result.arms.lexical.nonSeedRequiredRecall,
  );
  assert.ok(
    result.arms.typedClosure.nonSeedRequiredRecall >
      result.arms.shuffledClosure.nonSeedRequiredRecall,
  );
  for (const arm of Object.values(result.arms)) {
    assert.ok(arm.referenceTokens <= result.effectiveOptions.maximumTokens);
    assert.ok(arm.selectedArtifactIds.length <= result.effectiveOptions.maximumArtifacts);
  }
});

test('emits evidence-backed typed facts and proof-carrying closure paths', () => {
  const result = runGraphRescueExperiment();
  const compiled = result.compilations.typedClosure;
  const promotion = compiled.proofPaths.find(({ to }) => to === 'promote-candidate');

  assert.equal(compiled.origin, 'static-analysis');
  assert.equal(compiled.evidenceBackedFacts, compiled.emittedFacts);
  assert.equal(compiled.typedRelations, 4);
  assert.equal(compiled.derivedRelations, 4);
  assert.deepEqual(promotion, {
    from: 'cancel-booking',
    to: 'promote-candidate',
    depth: 2,
    steps: 2,
  });
});

test('is invariant to artifact and edge input ordering', () => {
  const reordered = {
    ...defaultGraphRescueFixture,
    artifacts: [...defaultGraphRescueFixture.artifacts].reverse(),
    edges: [...defaultGraphRescueFixture.edges].reverse(),
    placeboEdges: [...defaultGraphRescueFixture.placeboEdges].reverse(),
  };
  const baseline = runGraphRescueExperiment();
  const result = runGraphRescueExperiment(reordered);

  assert.deepEqual(result.arms, baseline.arms);
  assert.deepEqual(result.compilations, baseline.compilations);
  assert.equal(result.outcome, baseline.outcome);
});

test('rejects evidence-free true relationships', () => {
  const fixture = {
    ...defaultGraphRescueFixture,
    edges: defaultGraphRescueFixture.edges.map((edge, index) =>
      index === 0 ? { ...edge, evidence: '' } : edge,
    ),
  };

  assert.throws(
    () => runGraphRescueExperiment(fixture),
    /Every true edge requires a type and deterministic evidence/,
  );
});

test('builds a real-workspace fixture with a degree-matched control graph', () => {
  const workspaces = [
    {
      id: 'app',
      path: 'apps/app',
      domain: 'app',
      packageName: '@fixture/app',
      dependencyIds: ['api'],
      dependencyEvidenceById: { api: ['workspace-manifest'] },
    },
    {
      id: 'api',
      path: 'packages/api',
      domain: 'api',
      packageName: '@fixture/api',
      dependencyIds: ['storage'],
      dependencyEvidenceById: { storage: ['workspace-manifest'] },
    },
    {
      id: 'storage',
      path: 'packages/storage',
      domain: 'storage',
      packageName: '@fixture/storage',
      dependencyIds: ['docs'],
      dependencyEvidenceById: { docs: ['declared-domain'] },
    },
    {
      id: 'docs',
      path: 'packages/docs',
      domain: 'docs',
      packageName: '@fixture/docs',
      dependencyIds: ['app'],
      dependencyEvidenceById: { app: ['declared-domain'] },
    },
  ];
  const fixture = buildWorkspaceGraphRescueFixture(
    {
      map: {
        domains: workspaces.map(({ domain }) => ({
          id: domain,
          description: `${domain} boundary`,
        })),
      },
      workspaces,
    },
    {
      id: 'workspace-history',
      task: 'Change the application behavior.',
      seedWorkspaceId: 'app',
      requiredWorkspaceIds: ['app', 'api', 'storage'],
      lexicalEvidenceByWorkspaceId: {
        app: ['application'],
      },
    },
  );
  const result = runGraphRescueExperiment(fixture, {
    maximumArtifacts: 3,
    maximumDepth: 2,
  });

  assert.equal(result.fixture.degreesMatched, true);
  assert.equal(result.arms.typedClosure.complete, true);
  assert.ok(
    result.arms.typedClosure.nonSeedRequiredRecall >
      result.arms.shuffledClosure.nonSeedRequiredRecall,
  );
});
