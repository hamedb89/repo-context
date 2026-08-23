import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  buildConceptMindmap,
  buildDrizzleErView,
  buildReactRouterView,
  buildWorkspaceLens,
  measureSemanticDiagram,
  measureViewCombinations,
  renderSemanticDiagram,
} from './semantic-mermaid-views.js';

const topology = {
  kind: 'topology',
  nodes: [
    {
      ref: 'n0',
      id: 'api',
      domain: 'api',
      path: 'packages/api',
    },
    {
      ref: 'n1',
      id: 'storage',
      domain: 'data',
      path: 'packages/storage',
    },
    {
      ref: 'n2',
      id: 'web',
      domain: 'web',
      path: 'apps/web',
    },
  ],
  edges: [
    {
      from: 'n0',
      to: 'n1',
      sources: ['workspace-manifest'],
    },
    {
      from: 'n2',
      to: 'n0',
      sources: ['declared-workspace'],
    },
  ],
};

test('builds a bounded workspace lens with dependency context', () => {
  const view = buildWorkspaceLens(topology, {
    id: 'frontend',
    lens: 'frontend',
    domains: ['web'],
    include: 'dependencies',
  });
  assert.equal(view.mermaidType, 'flowchart');
  assert.deepEqual(
    view.nodes.map(({ ref }) => ref),
    ['n0', 'n2'],
  );
  assert.deepEqual(
    view.edges.map(({ from, to }) => ({ from, to })),
    [
      {
        from: 'n2',
        to: 'n0',
      },
    ],
  );
  assert.equal(measureSemanticDiagram(view).variants.mermaid.exactStructuralCoverage, true);
});

test('extracts direct React Router declarations into a flowchart', () => {
  const view = buildReactRouterView(
    `
    export default [
      index('./routes/home.tsx'),
      route('path/:id', './routes/handler.tsx'),
      route("*", "./routes/$.tsx"),
    ]
  `,
    { id: 'routes', lens: 'frontend' },
  );
  assert.equal(view.nodes.length, 4);
  assert.equal(view.edges.length, 3);
  assert.match(renderSemanticDiagram(view, 'mermaid'), /flowchart LR/);
  assert.match(renderSemanticDiagram(view, 'mermaid'), /path\/:id/);
});

test('renders concept evidence as a structurally complete mindmap', () => {
  const view = buildConceptMindmap(
    {
      concepts: [
        {
          id: 'authentication',
          domains: ['api', 'web'],
          entryPoints: ['src/auth.ts'],
          contracts: ['docs/auth.md'],
          tests: ['src/auth.test.ts'],
        },
      ],
    },
    {
      id: 'authentication-evidence',
      concept: 'authentication',
    },
  );
  assert.equal(view.mermaidType, 'mindmap');
  assert.equal(view.nodes.length, 10);
  assert.equal(view.edges.length, 9);
  assert.equal(measureSemanticDiagram(view).variants.mermaid.exactStructuralCoverage, true);
});

test('derives a focused ER diagram from Drizzle foreign-key metadata', () => {
  const snapshot = {
    tables: {
      users: {
        name: 'users',
        columns: {
          id: { name: 'id', type: 'text', primaryKey: true, notNull: true },
        },
        foreignKeys: {},
        indexes: {},
        uniqueConstraints: {},
      },
      sessions: {
        name: 'sessions',
        columns: {
          id: { name: 'id', type: 'text', primaryKey: true, notNull: true },
          user_id: { name: 'user_id', type: 'text', notNull: true },
        },
        foreignKeys: {
          sessions_user_fk: {
            tableFrom: 'sessions',
            tableTo: 'users',
            columnsFrom: ['user_id'],
            columnsTo: ['id'],
          },
        },
        indexes: {},
        uniqueConstraints: {},
      },
      tokens: {
        name: 'tokens',
        columns: {
          id: { name: 'id', type: 'text', primaryKey: true, notNull: true },
          user_id: { name: 'user_id', type: 'text', notNull: false },
        },
        foreignKeys: {
          tokens_user_fk: {
            tableFrom: 'tokens',
            tableTo: 'users',
            columnsFrom: ['user_id'],
            columnsTo: ['id'],
          },
        },
        indexes: {},
        uniqueConstraints: {},
      },
      profiles: {
        name: 'profiles',
        columns: {
          id: { name: 'id', type: 'text', primaryKey: true, notNull: true },
          user_id: { name: 'user_id', type: 'text', notNull: false },
        },
        foreignKeys: {
          profiles_user_fk: {
            tableFrom: 'profiles',
            tableTo: 'users',
            columnsFrom: ['user_id'],
            columnsTo: ['id'],
          },
        },
        indexes: {
          profiles_user_unique: {
            columns: ['user_id'],
            isUnique: true,
          },
        },
        uniqueConstraints: {},
      },
    },
  };
  const view = buildDrizzleErView(snapshot, {
    id: 'identity-data',
    seeds: ['users'],
    hops: 1,
  });
  assert.equal(view.mermaidType, 'erDiagram');
  assert.deepEqual(
    view.nodes.map(({ ref }) => ref),
    ['profiles', 'sessions', 'tokens', 'users'],
  );
  assert.deepEqual(
    view.edges.map(({ cardinality }) => cardinality).sort(),
    ['o|--o|', '||--o{', 'o|--o{'].sort(),
  );
  const measurement = measureSemanticDiagram(view);
  assert.equal(measurement.variants.mermaid.exactStructuralCoverage, true);
  assert.match(renderSemanticDiagram(view, 'mermaid'), /erDiagram/);
});

test('enumerates ranked view bundles and reports fact deduplication by encoding policy', () => {
  const frontend = buildWorkspaceLens(topology, {
    id: 'frontend',
    lens: 'frontend',
    domains: ['web'],
    include: 'dependencies',
  });
  const data = buildWorkspaceLens(topology, {
    id: 'data',
    lens: 'data',
    domains: ['api', 'data'],
    include: 'dependencies',
  });
  const measured = measureViewCombinations(
    [
      { id: 'frontend', value: frontend },
      { id: 'data', value: data },
    ],
    [
      {
        id: 'layers',
        components: ['frontend', 'data'],
        preferred: [['frontend', 'data']],
      },
    ],
  );
  assert.equal(measured.candidates, 3);
  assert.deepEqual(measured.results[0].results[0].components, ['frontend', 'data']);
  assert.ok(measured.results[0].results[0].duplicateFacts > 0);
  assert.ok(measured.results[0].results[0].policies['compact-mixed'].referenceTokens > 0);
});
