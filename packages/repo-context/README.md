# repo-context

`repo-context` compiles a large repository into small, evidence-linked Markdown
diagrams and source slices for coding agents.

```mermaid
flowchart LR
  Q["Task query"] --> S["Select relevant typed facts"]
  M["Repository map"] --> G["Evidence-linked fact graph"]
  W["Workspace manifests"] --> G
  G --> S
  S --> A["Algebraic view"]
  A --> R["Mermaid or compact Markdown"]
  R --> P["Bounded context pack"]
  X["Source slices"] --> P
  G -. "fingerprinted cache" .-> C["Warm facts and views"]
  C -. "reuse" .-> A
```

Instead of asking an agent to rediscover the repository on every task,
`repo-context` extracts typed facts once, selects a query-sized neighborhood, and
renders the relationship structure in a compact form. Source slices remain the
primary evidence; diagrams are an orientation layer, never the source of truth.

The model is:

```text
context(q) = source_evidence(q)
           ⊕ render(project(traverse(select(fact_graph, q))))
```

This is efficient because it separates repository truth from its presentation:

- one evidence-linked fact graph can produce frontend, data, route, contract, or
  authentication views;
- the algebra selects only the facts relevant to the task;
- Mermaid and Markdown express repeated relationships with less scaffolding than
  equivalent JSON in the experiments;
- facts, views, renderings, and bundles are cached by fingerprint;
- evidence-aware invalidation rebuilds only affected layers.

> [!CAUTION]
> **Evidence confidence is low and experimental.** Structural fidelity, cache
> behavior, safety contracts, and output budgets are tested. The real-repository
> sample is still small, and end-to-end agent latency and token savings have not
> been established.

## Example generated views

These simplified examples show the shapes emitted by the current adapters.
Actual labels and neighborhoods come from repository evidence and the task query.

### Dependency graph

```mermaid
flowchart LR
  a["Component A"] -->|"depends on"| b["Component B"]
  a -->|"depends on"| c["Component C"]
  c -->|"depends on"| d["Component D"]
```

### Declaration graph

```mermaid
flowchart LR
  registry["Registry"] -->|"declares"| path["path/:parameter"]
  path -->|"loads"| handler["Handler"]
  handler -->|"uses"| contract["Contract"]
```

### Evidence hierarchy

```mermaid
mindmap
  root((Concept))
    Groups
      Group A
      Group B
    Components
      Component A
      Component B
    Evidence
      Entry point
      Boundary
      Verification
```

### Entity relationships

```mermaid
erDiagram
  ENTITY_A ||--o{ ENTITY_B : relates
  ENTITY_A ||--o{ ENTITY_C : owns
  ENTITY_C ||--o{ ENTITY_D : contains
```

## What we measured

The latest isolated experiments used three repository snapshots totaling 65
workspaces and 112 dependency edges. Every tested representation round-tripped
to the same normalized facts.

| Experiment                                                  |   JSON | Markdown edge list | Mermaid | Result                       |
| ----------------------------------------------------------- | -----: | -----------------: | ------: | ---------------------------- |
| 65 query-scoped impact views, mean reference tokens         | 191.57 |             145.42 |  149.20 | 65/65 exact round trips      |
| Six large-repository semantic views, total reference tokens |  4,411 |              3,060 |   2,350 | 6/6 exact node/edge coverage |

For the six semantic views, Mermaid was 46.72% smaller than equivalent JSON.
Different structures favored different formats, which is why bundles may combine
compact Markdown dependency edges with native Mermaid diagrams.

A single guarded, read-only prompt experiment asked a typical frontend
orientation question against the same large-repository snapshot:

| Context route         | Input reference tokens | Exact answer | Read-only guardrail |
| --------------------- | ---------------------: | -----------: | ------------------: |
| JSON bundle           |                    851 |          Yes |              Passed |
| Native Mermaid bundle |                    695 |          Yes |              Passed |
| Compact mixed bundle  |                    682 |          Yes |              Passed |

These are deterministic `o200k_base` reference counts from one prompt scenario,
not provider billing or a general quality result. See
[the diagram experiment](docs/markdown-diagram-context-experiments.md),
[the prompt experiment](docs/prompt-context-experiments.md), and
[the cache use cases](docs/context-algebra-use-cases.md).

## Diagram views

The diagram grammar follows the evidence:

| Lens                                | Verified relationship            | Representation      |
| ----------------------------------- | -------------------------------- | ------------------- |
| Frontend, data, native              | Workspace dependencies           | Mermaid `flowchart` |
| Frontend routes                     | Direct React Router declarations | Mermaid `flowchart` |
| Authentication, contracts, features | Mapped evidence hierarchy        | Mermaid `mindmap`   |
| Data model                          | Drizzle snapshot foreign keys    | Mermaid `erDiagram` |
| Compact dependency bundle           | Typed nodes and edges            | Markdown edge list  |

Runtime sequence and state-transition diagrams are intentionally rejected unless
the repository provides evidence for runtime ordering or transitions.

## Algebraic views

The renderer is backed by an executable, typed context algebra. A frontend
dependency view can be described as:

```text
F = select Workspace where domain ∈ {"web"}
D = traverse F through depends_on direction=out depth=1
E = induced D with relations {"depends_on"}
emit render(E, flowchart)
```

The algebra supports typed entities and directed relations, selection, union,
intersection, difference, bounded traversal, induced relations, and
proof-carrying transitive closure. Every fact requires evidence or a proof path.
Relation types also declare compatible renderers, preventing a dependency edge
from being mislabeled as runtime sequence.

The current executable DSL uses versioned JSON programs. See
[the typed algebra specification and examples](docs/markdown-diagram-context-experiments.md#typed-context-algebra).

## Install

```sh
npm install --save-dev @hamedb89/repo-context
```

Or run it without installing:

```sh
npx @hamedb89/repo-context map check --json
```

The published CLI supports Node.js 20+ and requires Git. `map check` also
requires [`ripgrep`](https://github.com/BurntSushi/ripgrep); benchmarks require
[`hyperfine`](https://github.com/sharkdp/hyperfine).

## Quick start

Create `repo-context.json` in the repository root and point it at an authored
repository map:

```json
{
  "schemaVersion": 1,
  "mapPath": "docs/architecture/repo-map.json",
  "workspace": {
    "roots": ["apps", "packages"],
    "localPackagePrefixes": ["@acme/"],
    "nativeBoundaries": []
  },
  "semantic": {
    "enabled": true,
    "maximumTokens": 260,
    "maximumEntities": 14,
    "maximumDepth": 2,
    "learning": "passive"
  }
}
```

The versioned schemas in [`schema/`](schema) describe the full configuration and
repository-map formats.

Request a bounded source pack with a semantic diagram:

```sh
repo-context context "web navigation routes" --semantic --budget 800 --json
```

Useful follow-up commands:

```sh
repo-context orient --summary --json
repo-context where authentication --summary --json
repo-context impact --changed --summary --json
repo-context test affected --changed --summary --json
repo-context map check --json
```

Every JSON response has a versioned envelope with `schemaVersion`, `status`,
`command`, confidence, evidence, truncation, and next actions. The fast
`UTF-8 bytes / 4` token estimate is a context-size guide, not provider billing.

### Worktree, verification, and usage controls

The CLI also provides bounded engineering-control-plane commands:

```sh
repo-context worktree preflight --json
repo-context worktree handoff --task auth-fix --scope packages/auth --json
repo-context verify --plan --json
repo-context audit tokens --limit 20 --json
repo-context usage summarize --json
```

These outputs contain repository metadata, paths, fingerprints, counts, and
bounded evidence. They do not include prompts, transcripts, or source contents.
`usage summarize` reports local estimates and should not be interpreted as
provider billing or a guarantee of agent token savings.

Knowledge relationships can be audited and queried when a repository maintains a
knowledge DSL file:

```sh
repo-context audit --knowledge docs/architecture/knowledge.dsl --json
repo-context query 'feature("authentication") -> packages|tests' --json
```

### Codex token usage

Guard the active Codex task before starting another broad slice:

```sh
repo-context codex guard --current --mcp
```

The guard resolves `CODEX_THREAD_ID`, includes its worker and approval-review
sessions, and returns `ok`, `warning`, or `critical`. Deterministic signals cover
raw context pressure, cached replay, thread length, tool churn, repeated
continuations, large or ambient-UI prompts, context compaction, approval churn,
and oversized tool output. `--mcp` emits the compact JSON receipt expected by
agent skills.

Raise noisy thresholds persistently in `repo-context.json`. Both groups are
partial; omitted values keep their defaults:

```json
{
  "schemaVersion": 1,
  "codex": {
    "guard": {
      "warning": {
        "rawTokens": 35000000,
        "userTurns": 30,
        "ambientUiPrompts": 3
      },
      "critical": {
        "rawTokens": 70000000,
        "userTurns": 60,
        "ambientUiPrompts": 10
      }
    }
  }
}
```

Use repeatable CLI overrides for a single run:

```sh
repo-context codex guard --current \
  --warning-threshold toolCalls=225 \
  --critical-threshold toolCalls=450 \
  --mcp
```

Run `repo-context --help` for every threshold name. Warning values must not
exceed their matching critical values. Guard receipts include the effective
thresholds so agent integrations can verify which policy was applied.

Trace historical token-count events from the local Codex session store:

```sh
repo-context codex usage --days 7 --explain
repo-context codex usage \
  --date 2026-07-30 \
  --timezone Europe/Berlin \
  --limit 20 \
  --json
```

The report uses timestamped deltas, so a task that spans calendar days is
attributed to the day where each model call happened. It includes cached versus
uncached input, output and reasoning tokens, model calls, tool calls, and
breakdowns by day, task, project, model, effort, and worker kind. Current and
archived sessions are both included.

`--explain` adds coaching for detected mega-threads, repeated short continuation
prompts, large prompt chains, low cache reuse, and dominant subagent usage.
Reports retain only prompt counts and character sizes—not raw prompt text or
full filesystem paths. Use `--codex-home <path>` to inspect a non-default Codex
data directory.

## Semantic cache and learning

The local cache has four independently reusable layers:

```text
source evidence
  → typed facts
  → algebra view
  → rendered view
  → task bundle
```

Repository-map or relevant manifest changes invalidate dependent facts and
views. Ordinary implementation edits do not rebuild an unchanged workspace
topology. If a route table changes, the route view can miss while an unaffected
dependency view remains warm.

Local warmth reduces extraction and rendering work. It does **not** reduce model
input tokens when the complete bundle is sent again. Agent-context reuse is a
separate optimization and should occur only when the consumer can verify that a
previous view is still present.

Passive learning stores hashed query signatures, view fingerprints, counts, and
timestamps for diagnostics. It does not change repository truth. Validated
associations are recorded only after a completed task supplies the files that
were actually useful:

```sh
repo-context feedback record \
  --query "where is authentication callback handled" \
  --useful apps/api/src/auth/callback.ts \
  --json
```

The semantic cache is local, owner-readable, contains no raw prompts, and must
live directly beneath `.repo-context`. Clear it independently with:

```sh
repo-context cache semantic clean --json
```

See [semantic cache behavior and invalidation](docs/semantic-context-cache.md).

## Retrieval and evidence

`context` also works as bounded, read-only source retrieval without a semantic
map. It groups small source windows by file and keeps the serialized pack within
the requested budget:

```sh
repo-context --root /path/to/repository \
  context "authentication callback" --budget 800 --json
```

Local A/B and suite runners compare retrieval policies without retaining source:

```sh
repo-context bench ab "authentication callback" --budget 800 --json
repo-context bench suite --suite /private/path/suite.json --json
repo-context bench falsify --suite /private/path/suite.json \
  --record-evidence --json
```

Gold-path comparisons are oracle-assisted whole-file context baselines, not
measured end-to-end agent savings. Keep private suites and source snapshots
outside this repository. Published aggregates retain suite hashes, snapshot
fingerprints, effective options, and timestamps.

Repository-specific calibration remains unproven. Earlier historical calibration
results were contaminated by corpus leakage and are not product evidence. The
current falsification runner separates recall, abstention, safety, and paired
significance. See [retrieval experiments](docs/retrieval-experiments.md) and the
[calibration evidence audit](docs/calibration-evidence.md).

## Repository maps

Maps connect concepts and semantic domains to workspace boundaries, landmarks,
dependencies, tests, and verification commands. Optional source markers add
local evidence:

```ts
// @acme:domain api
// @acme:role application-entry
// @acme:flow http-request
```

Impact traverses workspace dependencies before reporting affected semantic
domains. `map check --json` always emits a validation receipt and exits with code
`2` for an invalid map, making it suitable for CI.

## Agent and library integration

Print or install the bundled Codex skill:

```sh
repo-context skill print --format codex
repo-context skill install --format codex --path .codex/skills
```

The CLI is a thin wrapper around the ESM library:

```js
import { loadRepoContext, whereRepositoryConcept } from '@hamedb89/repo-context';

const context = await loadRepoContext(process.cwd());
const result = await whereRepositoryConcept(context, 'authentication');
```

## Development

This repository pins Bun 1.3.14 with [mise](https://mise.jdx.dev/):

```sh
bun install
bun test
bun run check
```

Run the isolated experiments with:

```sh
bun run experiment:graph-rescue -- --pretty
bun run experiment:diagrams -- --pretty
bun run experiment:semantic-diagrams -- \
  --target large=/path/to/repository \
  --spec examples/semantic-diagram-views.example.json \
  --pretty
bun run experiment:prompts -- \
  --target large=/path/to/repository \
  --views examples/semantic-diagram-views.example.json \
  --suite examples/prompt-context-suite.example.json
```

## License

[MIT](LICENSE)
