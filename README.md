# repo-context

`repo-context` turns a small, declared repository map into bounded evidence for
agents and developer tools. It answers product-language, change-impact, and
affected-test questions without dumping a broad repository search into model
context.

```sh
repo-context where authentication --summary --json
repo-context impact --changed --summary --json
repo-context test affected --changed --summary --json
repo-context map check --json
repo-context bench
```

The compact JSON receipt includes a directional response-token estimate using
the deterministic `UTF-8 bytes / 4` heuristic. It is a context-size metric, not
provider billing.

## Configuration

Create `repo-context.json` at the repository root:

```json
{
  "schemaVersion": 1,
  "mapPath": "docs/architecture/repo-map.json",
  "workspace": {
    "roots": ["apps", "packages"],
    "localPackagePrefixes": ["@acme/"],
    "nativeBoundaries": []
  },
  "markers": {
    "prefix": "acme"
  },
  "source": {
    "ignoredPaths": [".repo-context/benchmarks/baseline.json"]
  },
  "commands": {
    "mapInspect": "repo-context map inspect {domain} --json",
    "mapCheck": "repo-context map check --json",
    "fallbackSearchRoots": ["apps", "packages", "docs"],
    "fallbackTest": "pnpm test",
    "testsByDomain": {
      "api": ["pnpm --filter @acme/api test"]
    },
    "verificationRules": [
      {
        "domains": ["contracts"],
        "commands": ["pnpm verify:contracts"]
      }
    ]
  },
  "benchmark": {
    "artifactDirectory": ".repo-context/benchmarks",
    "baselinePath": ".repo-context/benchmarks/baseline.json",
    "scenarios": []
  }
}
```

Landmarks use configurable marker names:

```ts
// @acme:domain api
// @acme:role application-entry
// @acme:flow http-request
```

The map and configuration formats are versioned in [`schema/`](./schema).
The JSON contracts are intended to remain portable even when another
implementation is written in a language other than JavaScript.

## Library API

The CLI is a thin wrapper around the dependency-free ESM library:

```js
import {
  loadRepoContext,
  whereRepositoryConcept,
} from '@hamedb89/repo-context'

const context = await loadRepoContext(process.cwd())
const result = await whereRepositoryConcept(context, 'authentication')
```

Node.js 20 or newer and Git are required. `map check` uses `rg`; benchmarking
also requires `hyperfine`.
