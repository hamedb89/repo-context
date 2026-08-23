import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ContextAlgebra,
  enumerateCombinations,
  rankPreferredCombinations,
} from './context-algebra.js';

const workspaceAlgebra = () => {
  const algebra = new ContextAlgebra()
    .defineEntityType('Workspace', { requiredAttributes: ['domain'] })
    .defineRelationType('depends_on', {
      from: ['Workspace'],
      to: ['Workspace'],
      renderers: ['flowchart', 'edge-list'],
    })
    .defineRelationType('reachable_through_dependency', {
      from: ['Workspace'],
      to: ['Workspace'],
      renderers: ['flowchart', 'edge-list'],
    });
  const evidence = { kind: 'workspace-manifest', source: 'fixture' };
  const contracts = algebra.addEntity(
    'Workspace',
    'contracts',
    {
      domain: 'contracts',
    },
    { evidence },
  );
  const api = algebra.addEntity(
    'Workspace',
    'api',
    {
      domain: 'api',
    },
    { evidence },
  );
  const web = algebra.addEntity(
    'Workspace',
    'web',
    {
      domain: 'web',
    },
    { evidence },
  );
  algebra.addRelation('depends_on', api.key, contracts.key, {}, { evidence });
  algebra.addRelation('depends_on', web.key, api.key, {}, { evidence });
  return algebra;
};

test('evaluates typed set, traversal, union, and induced-relation programs', () => {
  const algebra = workspaceAlgebra();
  const { result } = algebra.evaluate({
    version: 1,
    bindings: [
      {
        name: 'F',
        op: 'entities',
        type: 'Workspace',
        where: { domain: { in: ['web'] } },
      },
      {
        name: 'D',
        op: 'traverse',
        from: 'F',
        relation: 'depends_on',
        direction: 'out',
        depth: 1,
      },
      {
        name: 'N',
        op: 'union',
        inputs: ['F', 'D'],
      },
      {
        name: 'E',
        op: 'induced',
        entities: 'N',
        relations: ['depends_on'],
      },
    ],
    emit: 'E',
    renderAs: 'flowchart',
  });
  const projected = algebra.project(result);
  assert.deepEqual(
    projected.entities.map(({ id }) => id),
    ['api', 'web'],
  );
  assert.equal(projected.relations.length, 1);
  assert.equal(projected.relations[0].type, 'depends_on');
  assert.equal(algebra.validate().relations, 2);
});

test('derives bounded closure relations with evidence-linked proof paths', () => {
  const algebra = workspaceAlgebra();
  const seeds = algebra.selectEntities('Workspace', { id: 'web' });
  const closure = algebra.closure(seeds, 'depends_on', {
    direction: 'out',
    depth: 2,
    derivedType: 'reachable_through_dependency',
  });
  const projected = algebra.project(closure);
  assert.deepEqual(
    projected.entities.map(({ id }) => id),
    ['api', 'contracts', 'web'],
  );
  assert.deepEqual(
    projected.relations
      .map(({ attributes, derived, proof }) => ({
        depth: attributes.depth,
        derived,
        proofLength: proof.length,
      }))
      .sort((left, right) => left.depth - right.depth),
    [
      {
        depth: 1,
        derived: true,
        proofLength: 1,
      },
      {
        depth: 2,
        derived: true,
        proofLength: 2,
      },
    ],
  );
});

test('rejects unsupported renderer semantics and evidence-free facts', () => {
  const algebra = workspaceAlgebra();
  const all = algebra.all();
  assert.throws(() => algebra.assertRenderable(all, 'sequenceDiagram'), /cannot be rendered/);
  assert.throws(
    () => algebra.addEntity('Workspace', 'missing-evidence', { domain: 'api' }),
    /requires evidence or proof/,
  );
  const web = algebra.selectEntities('Workspace', { id: 'web' });
  const relation = algebra.selectRelations('depends_on');
  assert.throws(
    () => algebra.project(algebra.selection(web.entityKeys, relation.relationIds)),
    /omitted endpoint/,
  );
});

test('enumerates all bounded combinations while ranking sensible bundles first', () => {
  const combinations = enumerateCombinations(['M', 'D', 'X', 'S'], {
    maximumSize: 3,
    required: ['S'],
  });
  assert.equal(combinations.length, 7);
  const ranked = rankPreferredCombinations(combinations, [
    ['X', 'S'],
    ['M', 'X', 'S'],
  ]);
  assert.deepEqual(ranked.slice(0, 2), [
    ['X', 'S'],
    ['M', 'X', 'S'],
  ]);
});
