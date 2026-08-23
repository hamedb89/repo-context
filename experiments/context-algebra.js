import { createHash } from 'node:crypto';

const stableValue = (value) => {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, stableValue(value[key])]),
    );
  }
  return value;
};

const stableJson = (value) => JSON.stringify(stableValue(value));
const fingerprint = (value, length = 24) =>
  createHash('sha256').update(stableJson(value)).digest('hex').slice(0, length);
const entityKey = (type, id) => `${type}:${id}`;
const sorted = (values) => [...values].sort();
const evidenceKey = (value) => stableJson(value);

const normalizeEvidence = (evidence) => {
  const values = Array.isArray(evidence) ? evidence : evidence ? [evidence] : [];
  return [...new Map(values.map((value) => [evidenceKey(value), value])).values()].sort(
    (left, right) => evidenceKey(left).localeCompare(evidenceKey(right)),
  );
};

const mergeEvidence = (left, right) => normalizeEvidence([...left, ...right]);

const matchesCondition = (value, condition) => {
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) {
    return value === condition;
  }
  if ('eq' in condition) return value === condition.eq;
  if ('in' in condition) return condition.in.includes(value);
  if ('prefix' in condition) return typeof value === 'string' && value.startsWith(condition.prefix);
  if ('exists' in condition) return condition.exists ? value !== undefined : value === undefined;
  throw new Error(`Unknown algebra condition "${Object.keys(condition).join(',')}".`);
};

const matchesWhere = (fact, where = {}) =>
  Object.entries(where).every(([field, condition]) => {
    const value = field === 'id' || field === 'type' ? fact[field] : fact.attributes[field];
    return matchesCondition(value, condition);
  });

export class FactSelection {
  constructor(algebra, entityKeys = [], relationIds = [], derivedRelations = []) {
    this.algebra = algebra;
    this.entityKeys = new Set(entityKeys);
    this.relationIds = new Set(relationIds);
    this.derivedRelations = new Map(
      derivedRelations.map((relation) => [relation.factId, relation]),
    );
  }
}

export class ContextAlgebra {
  constructor() {
    this.entityTypes = new Map();
    this.relationTypes = new Map();
    this.entities = new Map();
    this.relations = new Map();
  }

  defineEntityType(name, options = {}) {
    if (this.entityTypes.has(name)) throw new Error(`Entity type "${name}" already exists.`);
    this.entityTypes.set(name, {
      requiredAttributes: options.requiredAttributes ?? [],
    });
    return this;
  }

  defineRelationType(name, options = {}) {
    if (this.relationTypes.has(name)) throw new Error(`Relation type "${name}" already exists.`);
    this.relationTypes.set(name, {
      from: options.from ?? [],
      to: options.to ?? [],
      renderers: new Set(options.renderers ?? []),
    });
    return this;
  }

  addEntity(type, id, attributes = {}, provenance = {}) {
    const schema = this.entityTypes.get(type);
    if (!schema) throw new Error(`Unknown entity type "${type}".`);
    if (typeof id !== 'string' || id.length === 0) throw new Error('Entity ID must be non-empty.');
    for (const attribute of schema.requiredAttributes) {
      if (!(attribute in attributes)) {
        throw new Error(`Entity "${type}:${id}" requires attribute "${attribute}".`);
      }
    }
    const evidence = normalizeEvidence(provenance.evidence);
    const proof = [...new Set(provenance.proof ?? [])].sort();
    if (evidence.length === 0 && proof.length === 0) {
      throw new Error(`Entity "${type}:${id}" requires evidence or proof.`);
    }
    const key = entityKey(type, id);
    const factId = fingerprint({ kind: 'entity', type, id, attributes });
    const existing = this.entities.get(key);
    if (existing) {
      if (existing.factId !== factId) {
        throw new Error(`Entity "${key}" was declared with conflicting attributes.`);
      }
      existing.evidence = mergeEvidence(existing.evidence, evidence);
      existing.proof = sorted(new Set([...existing.proof, ...proof]));
      return existing;
    }
    const fact = {
      factId,
      kind: 'entity',
      key,
      type,
      id,
      attributes: stableValue(attributes),
      evidence,
      proof,
      derived: evidence.length === 0,
    };
    this.entities.set(key, fact);
    return fact;
  }

  addRelation(type, from, to, attributes = {}, provenance = {}) {
    const schema = this.relationTypes.get(type);
    if (!schema) throw new Error(`Unknown relation type "${type}".`);
    const fromFact = this.entities.get(from);
    const toFact = this.entities.get(to);
    if (!fromFact || !toFact) {
      throw new Error(`Relation "${type}" has unresolved endpoint "${from}" -> "${to}".`);
    }
    if (schema.from.length > 0 && !schema.from.includes(fromFact.type)) {
      throw new Error(`Relation "${type}" cannot start at "${fromFact.type}".`);
    }
    if (schema.to.length > 0 && !schema.to.includes(toFact.type)) {
      throw new Error(`Relation "${type}" cannot end at "${toFact.type}".`);
    }
    const evidence = normalizeEvidence(provenance.evidence);
    const proof = [...new Set(provenance.proof ?? [])].sort();
    if (evidence.length === 0 && proof.length === 0) {
      throw new Error(`Relation "${type}" requires evidence or proof.`);
    }
    const factId = fingerprint({ kind: 'relation', type, from, to, attributes });
    const existing = this.relations.get(factId);
    if (existing) {
      existing.evidence = mergeEvidence(existing.evidence, evidence);
      existing.proof = sorted(new Set([...existing.proof, ...proof]));
      return existing;
    }
    const fact = {
      factId,
      kind: 'relation',
      type,
      from,
      to,
      attributes: stableValue(attributes),
      evidence,
      proof,
      derived: evidence.length === 0,
    };
    this.relations.set(factId, fact);
    return fact;
  }

  selection(entityKeys = [], relationIds = [], derivedRelations = []) {
    return new FactSelection(this, entityKeys, relationIds, derivedRelations);
  }

  all() {
    return this.selection(this.entities.keys(), this.relations.keys());
  }

  selectEntities(type, where = {}) {
    if (!this.entityTypes.has(type)) throw new Error(`Unknown entity type "${type}".`);
    return this.selection(
      [...this.entities.values()]
        .filter((fact) => fact.type === type && matchesWhere(fact, where))
        .map(({ key }) => key),
    );
  }

  selectRelations(type, where = {}) {
    if (!this.relationTypes.has(type)) throw new Error(`Unknown relation type "${type}".`);
    const relations = [...this.relations.values()].filter(
      (fact) => fact.type === type && matchesWhere(fact, where),
    );
    return this.selection(
      relations.flatMap(({ from, to }) => [from, to]),
      relations.map(({ factId }) => factId),
    );
  }

  union(...selections) {
    this.#sameAlgebra(selections);
    return this.selection(
      selections.flatMap((value) => [...value.entityKeys]),
      selections.flatMap((value) => [...value.relationIds]),
      selections.flatMap((value) => [...value.derivedRelations.values()]),
    );
  }

  intersect(...selections) {
    this.#sameAlgebra(selections);
    if (selections.length === 0) return this.selection();
    const entities = [...selections[0].entityKeys].filter((key) =>
      selections.slice(1).every((value) => value.entityKeys.has(key)),
    );
    const relations = [...selections[0].relationIds].filter((id) =>
      selections.slice(1).every((value) => value.relationIds.has(id)),
    );
    const derived = [...selections[0].derivedRelations.values()].filter(({ factId }) =>
      selections.slice(1).every((value) => value.derivedRelations.has(factId)),
    );
    return this.selection(entities, relations, derived);
  }

  difference(left, right) {
    this.#sameAlgebra([left, right]);
    return this.selection(
      [...left.entityKeys].filter((key) => !right.entityKeys.has(key)),
      [...left.relationIds].filter((id) => !right.relationIds.has(id)),
      [...left.derivedRelations.values()].filter(
        ({ factId }) => !right.derivedRelations.has(factId),
      ),
    );
  }

  traverse(seeds, relationType, options = {}) {
    this.#sameAlgebra([seeds]);
    if (!this.relationTypes.has(relationType)) {
      throw new Error(`Unknown relation type "${relationType}".`);
    }
    const direction = options.direction ?? 'out';
    const depth = options.depth ?? 1;
    if (!['out', 'in', 'both'].includes(direction)) {
      throw new Error(`Unknown traversal direction "${direction}".`);
    }
    if (!Number.isInteger(depth) || depth < 0) {
      throw new Error('Traversal depth must be a non-negative integer.');
    }
    const selectedEntities = new Set(options.includeSeeds === false ? [] : seeds.entityKeys);
    const selectedRelations = new Set();
    const visited = new Set(seeds.entityKeys);
    let frontier = new Set(seeds.entityKeys);
    for (let level = 0; level < depth; level += 1) {
      const next = new Set();
      for (const relation of this.relations.values()) {
        if (relation.type !== relationType) continue;
        if ((direction === 'out' || direction === 'both') && frontier.has(relation.from)) {
          if (!visited.has(relation.to)) next.add(relation.to);
          selectedRelations.add(relation.factId);
        }
        if ((direction === 'in' || direction === 'both') && frontier.has(relation.to)) {
          if (!visited.has(relation.from)) next.add(relation.from);
          selectedRelations.add(relation.factId);
        }
      }
      for (const key of next) {
        visited.add(key);
        selectedEntities.add(key);
      }
      frontier = next;
      if (next.size === 0) break;
    }
    return this.selection(selectedEntities, selectedRelations);
  }

  induced(entities, relationTypes = []) {
    this.#sameAlgebra([entities]);
    const allowed = new Set(relationTypes);
    const relations = [...this.relations.values()].filter(
      (relation) =>
        (allowed.size === 0 || allowed.has(relation.type)) &&
        entities.entityKeys.has(relation.from) &&
        entities.entityKeys.has(relation.to),
    );
    return this.selection(
      entities.entityKeys,
      relations.map(({ factId }) => factId),
      entities.derivedRelations.values(),
    );
  }

  closure(seeds, relationType, options = {}) {
    this.#sameAlgebra([seeds]);
    const derivedType = options.derivedType;
    const schema = this.relationTypes.get(derivedType);
    if (!schema) throw new Error(`Unknown derived relation type "${derivedType}".`);
    const direction = options.direction ?? 'out';
    const maximumDepth = options.depth ?? Number.POSITIVE_INFINITY;
    if (!['out', 'in'].includes(direction)) {
      throw new Error('Closure supports out or in direction.');
    }
    const entities = new Set(seeds.entityKeys);
    const derived = [];
    for (const seed of seeds.entityKeys) {
      const visited = new Set([seed]);
      const queue = [{ key: seed, path: [] }];
      while (queue.length > 0) {
        const current = queue.shift();
        if (current.path.length >= maximumDepth) continue;
        for (const relation of this.relations.values()) {
          if (relation.type !== relationType) continue;
          const matches =
            direction === 'out' ? relation.from === current.key : relation.to === current.key;
          if (!matches) continue;
          const next = direction === 'out' ? relation.to : relation.from;
          if (visited.has(next)) continue;
          visited.add(next);
          entities.add(next);
          const path = [...current.path, relation.factId];
          const attributes = { depth: path.length, via: path };
          const fact = {
            factId: fingerprint({
              kind: 'relation',
              type: derivedType,
              from: seed,
              to: next,
              attributes,
            }),
            kind: 'relation',
            type: derivedType,
            from: seed,
            to: next,
            attributes,
            evidence: normalizeEvidence(
              path.flatMap((id) => this.relations.get(id)?.evidence ?? []),
            ),
            proof: path,
            derived: true,
          };
          this.#validateRelationEndpoints(schema, fact);
          derived.push(fact);
          queue.push({ key: next, path });
        }
      }
    }
    return this.selection(
      entities,
      derived.map(({ factId }) => factId),
      derived,
    );
  }

  assertRenderable(selection, renderer) {
    this.#sameAlgebra([selection]);
    for (const relation of this.#selectionRelations(selection)) {
      const schema = this.relationTypes.get(relation.type);
      if (!schema?.renderers.has(renderer)) {
        throw new Error(`Relation "${relation.type}" cannot be rendered as "${renderer}".`);
      }
    }
    return selection;
  }

  evaluate(program) {
    if (program?.version !== 1 || !Array.isArray(program.bindings)) {
      throw new Error('Context algebra program requires version 1 and bindings.');
    }
    const bindings = new Map();
    const get = (name) => {
      const value = bindings.get(name);
      if (!value) throw new Error(`Unknown algebra binding "${name}".`);
      return value;
    };
    for (const binding of program.bindings) {
      if (!binding.name || bindings.has(binding.name)) {
        throw new Error(`Invalid or duplicate algebra binding "${binding.name}".`);
      }
      let value;
      if (binding.op === 'all') value = this.all();
      else if (binding.op === 'entities') {
        value = this.selectEntities(binding.type, binding.where);
      } else if (binding.op === 'relations') {
        value = this.selectRelations(binding.type, binding.where);
      } else if (binding.op === 'union') {
        value = this.union(...binding.inputs.map(get));
      } else if (binding.op === 'intersect') {
        value = this.intersect(...binding.inputs.map(get));
      } else if (binding.op === 'difference') {
        value = this.difference(get(binding.left), get(binding.right));
      } else if (binding.op === 'traverse') {
        value = this.traverse(get(binding.from), binding.relation, {
          direction: binding.direction,
          depth: binding.depth,
          includeSeeds: binding.includeSeeds,
        });
      } else if (binding.op === 'induced') {
        value = this.induced(get(binding.entities), binding.relations);
      } else if (binding.op === 'closure') {
        value = this.closure(get(binding.from), binding.relation, {
          direction: binding.direction,
          depth: binding.depth,
          derivedType: binding.derivedType,
        });
      } else {
        throw new Error(`Unknown algebra operation "${binding.op}".`);
      }
      bindings.set(binding.name, value);
    }
    const result = get(program.emit);
    if (program.renderAs) this.assertRenderable(result, program.renderAs);
    return { bindings, result };
  }

  project(selection) {
    this.#sameAlgebra([selection]);
    const entities = [...selection.entityKeys]
      .map((key) => this.entities.get(key))
      .filter(Boolean)
      .sort((left, right) => left.key.localeCompare(right.key));
    const relations = this.#selectionRelations(selection).sort((left, right) =>
      left.factId.localeCompare(right.factId),
    );
    for (const relation of relations) {
      if (!selection.entityKeys.has(relation.from) || !selection.entityKeys.has(relation.to)) {
        throw new Error(`Selected relation "${relation.factId}" has an omitted endpoint.`);
      }
      const availableProofs = new Set([
        ...this.entities.values().map(({ factId }) => factId),
        ...this.relations.keys(),
        ...selection.derivedRelations.keys(),
      ]);
      for (const proofId of relation.proof) {
        if (!availableProofs.has(proofId)) {
          throw new Error(`Selected relation proof "${proofId}" is unresolved.`);
        }
      }
      if (relation.evidence.length === 0 && relation.proof.length === 0) {
        throw new Error(`Selected relation "${relation.factId}" lacks evidence and proof.`);
      }
    }
    const factIds = [
      ...entities.map(({ factId }) => factId),
      ...relations.map(({ factId }) => factId),
    ].sort();
    return {
      schemaVersion: 1,
      entities,
      relations,
      factIds,
      fingerprint: fingerprint({ entities, relations }),
    };
  }

  validate() {
    for (const relation of this.relations.values()) {
      const schema = this.relationTypes.get(relation.type);
      this.#validateRelationEndpoints(schema, relation);
    }
    const facts = [...this.entities.values(), ...this.relations.values()];
    const factIds = new Set(facts.map(({ factId }) => factId));
    for (const fact of facts) {
      if (fact.evidence.length === 0 && fact.proof.length === 0) {
        throw new Error(`Fact "${fact.factId}" has neither evidence nor proof.`);
      }
      for (const proofId of fact.proof) {
        if (!factIds.has(proofId)) throw new Error(`Fact proof "${proofId}" is unresolved.`);
      }
    }
    return {
      entities: this.entities.size,
      relations: this.relations.size,
      fingerprint: fingerprint(facts),
    };
  }

  #sameAlgebra(selections) {
    if (selections.some((selection) => selection.algebra !== this)) {
      throw new Error('Algebra operations require selections from the same fact graph.');
    }
  }

  #selectionRelations(selection) {
    return [...selection.relationIds].flatMap((id) => {
      const relation = selection.derivedRelations.get(id) ?? this.relations.get(id);
      return relation ? [relation] : [];
    });
  }

  #validateRelationEndpoints(schema, relation) {
    if (!schema) throw new Error(`Unknown relation type "${relation.type}".`);
    const from = this.entities.get(relation.from);
    const to = this.entities.get(relation.to);
    if (!from || !to) throw new Error(`Relation "${relation.factId}" has unresolved endpoints.`);
    if (schema.from.length > 0 && !schema.from.includes(from.type)) {
      throw new Error(`Relation "${relation.type}" cannot start at "${from.type}".`);
    }
    if (schema.to.length > 0 && !schema.to.includes(to.type)) {
      throw new Error(`Relation "${relation.type}" cannot end at "${to.type}".`);
    }
  }
}

export const enumerateCombinations = (items, options = {}) => {
  if (items.length > 20) {
    throw new Error('Combination enumeration is limited to 20 components.');
  }
  const minimumSize = options.minimumSize ?? 1;
  const maximumSize = Math.min(options.maximumSize ?? items.length, items.length);
  const required = new Set(options.required ?? []);
  const combinations = [];
  for (let mask = 1; mask < 2 ** items.length; mask += 1) {
    const values = items.filter((_, index) => (mask & (1 << index)) !== 0);
    if (values.length < minimumSize || values.length > maximumSize) continue;
    if ([...required].some((item) => !values.includes(item))) continue;
    combinations.push(values);
  }
  return combinations.sort(
    (left, right) => left.length - right.length || left.join('\0').localeCompare(right.join('\0')),
  );
};

export const rankPreferredCombinations = (combinations, preferred = []) => {
  const rank = new Map(preferred.map((values, index) => [stableJson([...values].sort()), index]));
  return [...combinations].sort((left, right) => {
    const leftRank = rank.get(stableJson([...left].sort()));
    const rightRank = rank.get(stableJson([...right].sort()));
    if (leftRank !== undefined || rightRank !== undefined) {
      return (leftRank ?? Number.POSITIVE_INFINITY) - (rightRank ?? Number.POSITIVE_INFINITY);
    }
    return left.length - right.length || left.join('\0').localeCompare(right.join('\0'));
  });
};
