# Repository instructions

## Tooling

- Use Bun `1.3.14`, pinned in `mise.toml`, for repository development.
- Use `bun install` for dependencies, `bun test` for the fast test suite, and
  `bun run check` before handing off changes.
- Do not use npm, Yarn, or pnpm to manage this repository. npm commands in the
  README are installation examples for package consumers.
- Preserve Node.js 20+ runtime compatibility because the published CLI supports
  Node users. The full check runs the same suite under Bun and Node.

## Tests

- Keep tests compatible with both Bun and Node by using `node:test` and
  `node:assert`.
- Do not add Vitest unless the suite needs capabilities the built-in runners do
  not provide, such as extensive module mocking or browser-style environments.
- Add regression coverage for experiment metrics, safety validation, and
  privacy-safe evidence output when changing benchmark code.

## Experiment evidence

- Treat internal calibration metrics as tuning diagnostics, not independent
  product evidence.
- Record calibration feedback only when the useful files are known from an actual
  completed task; do not infer usefulness from a search result alone.
- Keep private suites and source outside this repository.
- Retain privacy-safe run metadata and aggregate JSON for every published result,
  including suite hash, snapshot fingerprints, effective options, and timestamp.
- Run falsification evidence with `--record-evidence`; its aggregate artifact is
  written beneath the ignored `.repo-context/benchmarks` directory.
- Describe the whole-file token comparison as an oracle gold-file baseline. Do
  not present it as measured end-to-end agent token savings.
