# Markdown diagram context experiments

This is an isolated serialization experiment. It does not change `orient`, `impact`, or
`context` receipts.

The experiment asks two narrow questions:

1. For a complete workspace dependency topology, how many reference tokens do equivalent
   compact JSON, Markdown edge-list, and Mermaid representations require?
2. For a query-scoped impact card, how do those representations compare when the card
   contains one changed workspace, its transitive dependents, and one evidence-linked
   causal path per affected workspace?

Each representation is parsed back into the same normalized facts. An exact round trip is
required. This checks deterministic structural fidelity; it does not demonstrate that a
model understood the structure.

## Run

The default target is the current repository:

```sh
bun run experiment:diagrams -- --pretty
```

Compare several configured local repositories without putting their paths in the result:

```sh
bun run experiment:diagrams -- \
  --target small=/path/to/small-repository \
  --target medium=/path/to/medium-repository \
  --target large=/path/to/large-repository \
  --output .repo-context/benchmarks/markdown-diagram-context.json \
  --pretty
```

Use opaque target IDs for private repositories. The aggregate output contains no source,
repository paths, workspace identifiers, or rendered diagrams. It retains:

- opaque snapshot and topology fingerprints;
- effective options and tokenizer identities;
- timestamp and run fingerprint;
- workspace, dependency, and impact-probe counts;
- token measurements and exact-round-trip counts.

Dependency evidence is derived independently for each edge from declared workspace
dependencies, declared domain dependencies, and discovered workspace manifests.

## Interpretation

The JSON variant is the baseline because current machine-facing receipts are JSON. A
negative `referenceTokenReductionPercentVsJson` means the Markdown representation is
larger.

This experiment can reject a representation that is structurally lossy or consistently
larger. It cannot establish faster or better agent reasoning. A second-stage evaluation
would need frozen logical questions over the same snapshots and would record:

- answer correctness;
- total input and output tokens;
- latency;
- wrong-file reads and source re-fetches;
- task completion, not merely diagram parsing.

Do not publish a token-savings or speed claim from this experiment alone.

## Semantic view experiment

`semantic-mermaid-views` tests a separate `lens × relation` layer without changing
production receipts. It currently supports:

| Adapter             | Lens examples           | Relationship                    | Mermaid type |
| ------------------- | ----------------------- | ------------------------------- | ------------ |
| `workspace-flow`    | frontend, data, native  | verified workspace dependencies | `flowchart`  |
| `react-router-flow` | frontend                | direct route declarations       | `flowchart`  |
| `concept-mindmap`   | authentication, feature | mapped evidence hierarchy       | `mindmap`    |
| `drizzle-er`        | data                    | snapshot foreign keys           | `erDiagram`  |

Run it with an explicit target and view specification:

```sh
bun run experiment:semantic-diagrams -- \
  --target large=/path/to/repository \
  --spec /path/to/semantic-diagram-views.json \
  --output .repo-context/benchmarks/semantic-mermaid-views.json \
  --pretty
```

See [`examples/semantic-diagram-views.example.json`](../examples/semantic-diagram-views.example.json)
for the specification shape. Drizzle snapshot filenames are repository-specific; point the
specification at an existing immutable snapshot.

Rendered labels and source paths are not retained in the aggregate result. Each view records
its adapter, lens, relation, Mermaid grammar, evidence fingerprint, node and edge counts,
token measurements, and deterministic structural coverage.

Runtime sequence diagrams and state-transition diagrams are intentionally unsupported.
Workspace dependencies do not prove call order, and concept artifact ordering does not prove
runtime sequence or state transitions.

## Typed context algebra

The semantic adapters compile through [`experiments/context-algebra.js`](../experiments/context-algebra.js).
This is the executable DSL layer; it is deliberately a structured algebra before it is a
textual language.

Its primitives are:

- typed entities and directed relations;
- mandatory evidence or a proof path for every fact;
- selection, union, intersection, difference, and induced relations;
- bounded incoming, outgoing, and bidirectional traversal;
- proof-carrying transitive closure;
- renderer compatibility declared on relation types;
- versioned programs with named bindings and one emitted selection.

An algebra program has the following shape:

```json
{
  "version": 1,
  "bindings": [
    {
      "name": "F",
      "op": "entities",
      "type": "Workspace",
      "where": { "domain": { "in": ["web"] } }
    },
    {
      "name": "D",
      "op": "traverse",
      "from": "F",
      "relation": "depends_on",
      "direction": "out",
      "depth": 1
    },
    {
      "name": "E",
      "op": "induced",
      "entities": "D",
      "relations": ["depends_on"]
    }
  ],
  "emit": "E",
  "renderAs": "flowchart"
}
```

The renderer guard rejects semantically unsupported conversions, such as rendering
`depends_on` as a sequence diagram. Derived closure relations retain the exact base-relation
fact IDs that form their proof path.

Semantic view specifications may also define `combinationSets`. Each set enumerates all
bounded component combinations, places explicitly preferred bundles first, measures overlap
using stable fact IDs, and evaluates three policies:

- `json`;
- `native-mermaid`;
- `compact-mixed`, using edge-list Markdown for dependency views and native Mermaid for
  specialized views.

The reported Pareto flag concerns only serialized tokens versus unique fact count. It is not
evidence that one bundle is better for task completion.

The current bundle renderer does not remove overlapping facts from separate diagrams because
doing so can leave a diagram with unresolved endpoints. `duplicateFacts` quantifies the
available consolidation opportunity for a later canonical bundle renderer.

See [`docs/context-algebra-use-cases.md`](context-algebra-use-cases.md) for cold, fact-warm,
view-warm, bundle-warm, partially invalidated, and agent-context-warm examples.
