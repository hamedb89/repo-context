import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildImpactPayload,
  buildRepositoryTopology,
  measureTopologyContext,
  renderTopologyContext,
} from './markdown-diagram-context.js';

const graphInput = {
  map: {
    domains: [
      {
        id: 'contracts',
        dependsOn: [],
      },
      {
        id: 'api',
        dependsOn: ['contracts'],
      },
      {
        id: 'web',
        dependsOn: ['contracts'],
      },
    ],
    workspaces: [
      {
        id: 'contracts',
        path: 'packages/contracts',
        domain: 'contracts',
        dependsOn: [],
      },
      {
        id: 'api',
        path: 'packages/api',
        domain: 'api',
        dependsOn: ['contracts'],
      },
      {
        id: 'web',
        path: 'apps/web',
        domain: 'web',
        dependsOn: [],
      },
    ],
  },
  workspaces: [
    {
      id: 'contracts',
      path: 'packages/contracts',
      domain: 'contracts',
      packageName: '@fixture/contracts',
      dependencyIds: [],
    },
    {
      id: 'api',
      path: 'packages/api',
      domain: 'api',
      packageName: '@fixture/api',
      dependencyIds: ['contracts'],
    },
    {
      id: 'web',
      path: 'apps/web',
      domain: 'web',
      packageName: '@fixture/web',
      dependencyIds: ['contracts'],
    },
  ],
  discovered: [
    {
      path: 'packages/contracts',
      packageName: '@fixture/contracts',
      localDependencyNames: [],
    },
    {
      path: 'packages/api',
      packageName: '@fixture/api',
      localDependencyNames: ['@fixture/contracts'],
    },
    {
      path: 'apps/web',
      packageName: '@fixture/web',
      localDependencyNames: ['@fixture/contracts'],
    },
  ],
};

test('renders equivalent repository topology facts in all experiment formats', () => {
  const topology = buildRepositoryTopology(graphInput);
  assert.equal(topology.nodes.length, 3);
  assert.deepEqual(topology.edges, [
    {
      from: 'n0',
      to: 'n1',
      sources: ['declared-domain', 'declared-workspace', 'workspace-manifest'],
    },
    {
      from: 'n2',
      to: 'n1',
      sources: ['declared-domain', 'workspace-manifest'],
    },
  ]);

  const measurement = measureTopologyContext(topology);
  for (const variant of Object.values(measurement.variants)) {
    assert.equal(variant.exactRoundTrip, true);
    assert.ok(variant.referenceTokens > 0);
  }
  assert.match(renderTopologyContext(topology, 'mermaid'), /```mermaid/);
  assert.match(renderTopologyContext(topology, 'markdown-edge-list'), /## Edges:/);
});

test('builds a transitive impact card with one evidence-linked causal path', () => {
  const topology = buildRepositoryTopology(graphInput);
  const impact = buildImpactPayload(topology, 'n1');
  assert.deepEqual(
    impact.nodes.map(({ ref, reason, via }) => ({ ref, reason, via })),
    [
      {
        ref: 'n0',
        reason: 'dependent',
        via: 'n1',
      },
      {
        ref: 'n1',
        reason: 'direct',
        via: null,
      },
      {
        ref: 'n2',
        reason: 'dependent',
        via: 'n1',
      },
    ],
  );
  assert.deepEqual(
    impact.edges.map(({ from, to }) => ({ from, to })),
    [
      {
        from: 'n1',
        to: 'n0',
      },
      {
        from: 'n1',
        to: 'n2',
      },
    ],
  );
  for (const variant of Object.values(measureTopologyContext(impact).variants)) {
    assert.equal(variant.exactRoundTrip, true);
  }
});

test('escapes diagram-sensitive labels without losing topology facts', () => {
  const topology = {
    kind: 'topology',
    nodes: [
      {
        ref: 'n0',
        id: 'api|edge',
        domain: 'core',
        path: 'packages/<api>/"entry"\nindex.ts',
      },
    ],
    edges: [],
  };
  const measurement = measureTopologyContext(topology);
  for (const variant of Object.values(measurement.variants)) {
    assert.equal(variant.exactRoundTrip, true);
  }
});
