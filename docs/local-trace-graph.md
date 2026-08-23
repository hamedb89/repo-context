# Local Trace Graph

The repository map now supports a small, package-local semantic layer. A
`.context.json` belongs beside the package or app it describes; code,
workspace manifests, and the existing `repo-map.json` remain the structural
source of truth.

## Commands

```sh
repo-context map check --json
repo-context map etch --json
repo-context repo map etch --json
repo-context where <concept> --json
repo-context impact --changed --json
repo-context context <query> --json
repo-context diagnostics list --json
repo-context diagnostics summarize --json
./bin/f release patch
```

`map check` validates trace domains against the map taxonomy, checks every
declared concept anchor, and, when `context.required` is enabled, requires a
trace at every discovered workspace boundary. `map etch` writes the
deterministic compiled graph to the configured `context.artifactPath` (default
`.f/repo-map.json`). The generated file contains relative paths only and is
ignored by Git.

The trace shape is intentionally small:

```json
{
  "domain": "planner",
  "responsibility": "Weekly schedule state machine",
  "concepts": { "planner-engine": "src/engine/index.ts" },
  "invariants": ["All time calculations use UTC epoch ms"],
  "tags": ["core", "client-safe"]
}
```

Concept paths are relative to the directory containing the trace. Root-level
traces may use repository-relative paths. A trace is advisory semantic context;
source slices and deterministic dependency evidence remain authoritative.

Validation observations can be retained explicitly:

```sh
repo-context map check --record-diagnostics --json
```

Records are written to `.repo-context/diagnostics.jsonl` with the command,
stable error code, repository-relative path, timestamp, and source fingerprint.
They intentionally omit issue messages, prompts, source contents, and other
free-form fields. `diagnostics summarize` groups recent history by error code
and path-derived boundary so repeated failures can guide a reviewed trace or
boundary update without silently modifying semantic truth.

## Releases

Use the repository-only alias for release requests:

```sh
./bin/f release patch
./bin/f release minor
./bin/f release major
```

This creates a reviewed Changeset for the public core package. It does not
publish locally. The GitHub workflow versions and publishes the public package
to npm with provenance; CLI, discovery, and benchmark packages remain private.

## Measured Checks

Measured on macOS, Bun `1.3.14`, with the repository's local `repo-map.json` and
`packages/repo-context/src/.context.json`. Commands were run with `hyperfine --warmup 2 --runs 10`
on 2026-08-23. These are CLI process timings, not an isolated compiler
microbenchmark:

| Command | Mean | Range |
| --- | ---: | ---: |
| `bun bin/repo-context.js map check --json` | 139.3 ms | 136.0-146.2 ms |
| `bun bin/repo-context.js map etch --json` | 119.8 ms | 117.0-122.0 ms |
| `bun bin/repo-context.js where repository-context --json` | 137.7 ms | 131.9-152.4 ms |

The current implementation prioritizes correctness and deterministic evidence
over the proposed sub-10 ms warm-query target. Achieving that target will
require a resident process or a cache lookup path that avoids Bun startup and
live marker scans. The acceptance gate currently passes with `bun run check`:
48 Bun tests and 48 Node tests pass, plus JavaScript syntax checks.
