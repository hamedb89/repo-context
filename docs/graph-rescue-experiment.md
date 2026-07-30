# Isolated graph-rescue experiment

This synthetic experiment asks one narrow question:

> With the seed, file cap, and token budget held constant, do real typed relationships
> recover required context that lexical matching and a fake graph miss?

The fixture models a late-cancellation change. The task wording directly matches several
irrelevant UI, documentation, analytics, and policy artifacts. The required refund,
capacity, event, and queue artifacts use different vocabulary and are connected to the
fixed cancellation seed by evidence-backed `calls`, `emits`, `writes`, and `triggers`
relationships.

## Arms

1. `lexical` ranks artifacts only by task-term overlap.
2. `typedClosure` compiles the real evidence-backed graph through the context DSL before
   using lexical fallback.
3. `shuffledClosure` compiles a deliberately false graph through the exact same DSL
   program before using the same fallback.

The shuffled graph preserves every node's incoming and outgoing degree. This prevents
graph size or connectivity alone from being treated as evidence that the real
relationships helped.

All arms use the same 800-reference-token budget, five-artifact cap, fixed seed, renderer,
and packer. The deciding metric is recall of required non-seed artifacts. The hypothesis
survives this fixture only when the typed closure beats both controls.

## Context program

Both graph arms execute this versioned program:

```json
{
  "version": 1,
  "bindings": [
    {
      "name": "seed",
      "op": "entities",
      "type": "Artifact",
      "where": { "seed": true }
    },
    {
      "name": "closure",
      "op": "closure",
      "from": "seed",
      "relation": "connects",
      "direction": "out",
      "depth": 2,
      "derivedType": "reachable_from_seed"
    },
    {
      "name": "typed_edges",
      "op": "induced",
      "entities": "closure",
      "relations": ["calls", "emits", "related", "triggers", "writes"]
    },
    {
      "name": "compiled_context",
      "op": "union",
      "inputs": ["closure", "typed_edges"]
    }
  ],
  "emit": "compiled_context",
  "renderAs": "context"
}
```

In plain language: select the known cancellation artifact, follow relationships for at
most two steps, retain the concrete typed edges between the selected artifacts, and emit
one evidence-linked context view. Derived reachability facts carry the exact source-edge
proof path.

## Run

```sh
bun run experiment:graph-rescue -- --pretty
```

Optional controls:

```sh
bun run experiment:graph-rescue -- \
  --budget 800 \
  --maximum-artifacts 5 \
  --depth 2 \
  --pretty
```

Run the same DSL over a real workspace dependency graph from the parent of a historical
commit:

```sh
bun run experiment:graph-rescue:history -- \
  --target opaque-id=/path/to/repository \
  --commit <historical-commit> \
  --seed <changed-workspace-id> \
  --budget 800 \
  --maximum-artifacts 12 \
  --depth 2 \
  --output .repo-context/benchmarks/workspace-graph-rescue.json \
  --pretty
```

The historical runner never checks out or modifies the target. It extracts the parent
commit into a disposable directory, derives changed workspaces from the commit, measures
lexical term presence in that parent snapshot, and deletes the snapshot after the run.
The retained result contains opaque commit and snapshot fingerprints rather than raw task
text, changed paths, or target source.

## Interpretation

This is a mechanism-capability test, not product evidence. It does not test seed
resolution, model comprehension, patch success, or performance on real repositories.
If the mechanism survives, the next step is to run the same three arms on clean parent
snapshots from completed tasks. Real-repository results require the uncontaminated corpus
and corrected loss-stage diagnostics described in `docs/stage-1-corpus-builder.md` and
`docs/evidence-plan.md`.
