import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'

const readJson = async (path) => JSON.parse(await readFile(resolve(path), 'utf8'))

test('keeps cache use cases internally consistent and scoped to serialization evidence', async () => {
  const [manifest, views] = await Promise.all([
    readJson('examples/context-algebra-use-cases.example.json'),
    readJson('examples/semantic-diagram-views.example.json'),
  ])
  assert.equal(manifest.version, 1)
  const stateIds = new Set(manifest.cacheModel.states)
  const layerIds = new Set(manifest.cacheModel.layers.map(({ id }) => id))
  assert.deepEqual([...layerIds], ['facts', 'views', 'renderings', 'bundles'])
  const availableComponents = new Set(views.views.map(({ id }) => id))
  const statuses = new Set([
    'hit',
    'miss',
    'partial-hit',
    'invalidated',
    'not-needed',
  ])
  const caseIds = new Set()
  for (const useCase of manifest.useCases) {
    assert.equal(caseIds.has(useCase.id), false)
    caseIds.add(useCase.id)
    assert.equal(stateIds.has(useCase.cacheBefore), true)
    assert.ok(useCase.components.length > 0)
    assert.equal(
      useCase.components.every((component) => availableComponents.has(component)),
      true,
    )
    assert.deepEqual(
      Object.keys(useCase.cachePlan),
      ['facts', 'views', 'renderings', 'bundles'],
    )
    assert.equal(
      Object.values(useCase.cachePlan).every((status) => statuses.has(status)),
      true,
    )
    assert.equal(useCase.modelInputReductionMeasured, false)
    assert.ok(['serialization-only', 'not-measured'].includes(
      useCase.exploratoryObservation.claim,
    ))
  }
})
