# repo-context

`repo-context` gives agents and developer tools focused, verifiable answers about a codebase—without sending a broad repository search into context.

It uses a small repository map to answer three practical questions:

- Where does a product concept live?
- What is affected by these changes?
- Which tests and verification commands should run?

## Install

```sh
npm install --save-dev @hamedb89/repo-context
```

Or run it without installing:

```sh
npx @hamedb89/repo-context map check --json
```

Requires Node.js 20+ and Git. `map check` also requires [`ripgrep`](https://github.com/BurntSushi/ripgrep); `bench` requires [`hyperfine`](https://github.com/sharkdp/hyperfine).

For development, this repository pins Bun with [mise](https://mise.jdx.dev/). Run `mise run test` for the fast suite, `mise run check` for Bun plus Node compatibility, and `mise run orient` to dogfood the local CLI.

## Quick start

Create `repo-context.json` in the repository root:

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
  "search": {
    "profiles": {
      "default": {
        "roots": ["apps", "packages", "docs"],
        "ignoredPaths": ["generated"],
        "limit": 40
      }
    }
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

Then add a repository map at `docs/architecture/repo-map.json` (or change `mapPath`). The versioned JSON schemas in [`schema/`](./schema) describe both files.

Mark important source files with the configured prefix:

```ts
// @acme:domain api
// @acme:role application-entry
// @acme:flow http-request
```

Ask focused questions:

```sh
repo-context orient --json
repo-context where authentication --summary --json
repo-context agent instructions --json
repo-context search authentication --profile default --json
repo-context inspect file packages/api/src/app.ts --json
repo-context impact --changed --summary --json
repo-context test affected --changed --summary --json
repo-context map check --json
repo-context bench
```

The JSON output includes an estimated response-token size (`UTF-8 bytes / 4`). It is a context-size guide, not provider billing.

## Stable JSON receipts

Every JSON response has a versioned envelope: `schemaVersion`, `status`, `command`, and command-specific `data`. Discovery receipts additionally report source state, confidence, evidence, truncation, and next actions. Consumers should branch on `schemaVersion` and `status` before reading `data`.

`orient --json` is the canonical first call. It reports the mapped domains, workspace boundaries, supported commands, and next bounded queries. `agent instructions --json` remains a compact compatibility-oriented bootstrap command for consuming skills.

Add `--measure-savings` to compare the core receipt with sending every file in the configured discovery-root profile. The result is an estimated context saving, not provider billing. Add `--record-usage` to append that receipt to `.repo-context/usage.jsonl` (configurable with `usage.artifactPath`).

```sh
repo-context orient --json --measure-savings
repo-context impact --changed --json --record-usage
```

Use `usage.baselineProfile` to choose which configured search profile defines the comparison baseline.

## Configurable runners

Verification commands can use the `{runner}` placeholder. Configure `commands.runner` per repository—for example `"npm"`, `"bun"`, `"pnpm"`, or `"mise run"`—and keep test and verification rules portable:

```json
{
  "commands": {
    "runner": "mise run",
    "fallbackTest": "{runner} test",
    "verificationRules": [
      { "domains": ["api"], "commands": ["{runner} check"] }
    ]
  }
}
```

## Agent skills

Use `repo-context orient --json` as the first repository-specific lookup in a consuming agent skill. It returns a compact, versioned workflow rather than the complete repository map, including the appropriate follow-up commands for concepts, source files, changes, and verification.

The package includes a `repo-context` skill at [`skills/repo-context/SKILL.md`](./skills/repo-context/SKILL.md) that follows this workflow. It is intentionally small: repository state remains in the command output so it is current for the checked source revision.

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

## License

[MIT](./LICENSE)
