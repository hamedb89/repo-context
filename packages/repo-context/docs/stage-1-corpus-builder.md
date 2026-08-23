# Stage 1 build ticket — parent-snapshot history corpus

## Objective

Build private, reproducible evaluation suites from a local Git repository without letting a
commit's completed change reveal its own answer. The builder creates a tuning suite and an
evaluation suite split by date, with every case evaluated against the target commit's parent
snapshot.

## Scope

Add a `bench corpus build` command and a corpus-builder module. It accepts an existing local
Git repository and writes only to an explicit, empty private output directory. Do not put
generated suites, snapshots, commit subjects, queries, or paths in this repository.

Initial command shape:

```sh
repo-context bench corpus build \
  --source /private/path/to/repository \
  --output /private/path/to/corpus-output \
  --cutoff 2026-01-01 \
  --max-cases 80 \
  --max-files 8 \
  --profile default
```

`--source` must be a local Git repository. A later wrapper may clone public URLs before
calling this command; cloning is not part of this first implementation.

## Private output

Fail if `--output` already exists or is not empty. Create this layout:

```text
<output>/
  tuning-suite.json
  evaluation-suite.json
  snapshots/<parent-commit>/
```

Each snapshot is a detached worktree of the source repository's private clone at a parent
commit. The suite stays version 1 by emitting one target per parent snapshot; each target's
`root` is relative to the suite file and may contain one or more cases sharing that parent.
This avoids changing `runEvaluationSuite`.

The builder may write a private source clone inside `<output>/.source`, but it must never
write worktrees or Git metadata into the source repository. Snapshot paths and raw cases are
private suite data; published evidence contains only hashes and aggregate counts.

## Exact case derivation

1. Enumerate only non-merge commits with one parent. Use committer time for the date cutoff.
2. For target commit `C`, derive the query from its subject. Skip blank subjects and subjects
   with fewer than two whitespace-separated words.
3. Materialize and search `C^`, never `C` or the current `HEAD`.
4. Inspect `git diff --name-status -M C^ C`:
   - `M`, `D`, and type changes use the parent path when it exists in `C^`;
   - `R* old new` uses `old` as the expected parent path and retains `new` only as private
     lineage metadata;
   - `A` paths are excluded because they did not exist before the task;
   - skip a commit if no expected parent-visible paths remain.
5. Retain only expected paths inside the selected search profile roots and outside ignored
   paths. Verify each remaining path is a readable regular file in `C^`.
6. Exclude commits with more than `--max-files` changed paths before filtering. Record the
   threshold and every effective option in private suite metadata.
7. Put commits strictly before `--cutoff` in `tuning-suite.json`; put commits on or after it
   in `evaluation-suite.json`. Case IDs are opaque hashes, not subjects or paths.

Any Git-derived map, co-change index, or learned policy evaluated against the evaluation
suite must be built only from commits before `--cutoff`. Enforce this boundary in code.

## Known limitation

Commit subjects are post-hoc developer change descriptions. They can be more specific or
less useful than an actual user request, so this corpus is a proxy for developer-task
retrieval, not a direct estimate of end-user prompt performance. Report that limitation
without assuming its direction.

## Failure meaning

If any target repository yields fewer than 30 usable positive cases after filtering, do not
weaken the filters to make the number look better. Add an appropriate repository or report
the corpus as too thin for a product-evidence run.

## Acceptance tests

- A temporary Git fixture covers modified, added, deleted, renamed, and merge commits.
- Generated cases search parent snapshots; a token introduced only in `C` is absent from
  the corresponding snapshot.
- Added files are excluded; deleted and renamed files resolve to their parent paths.
- Date cutoff creates disjoint tuning and evaluation suites with opaque case IDs.
- A non-empty output directory, non-Git source, invalid cutoff, and missing profile fail
  loudly without modifying the source repository.
- Both emitted suites are accepted by `runEvaluationSuite` when their snapshots contain a
  valid repository-context configuration.
- No public artifact or command summary contains commit subjects, queries, paths, source,
  or source code.

Run `bun test` and `bun run check` before handoff. Those checks validate the builder, not
retrieval quality; evidence begins only when a recorded private suite is evaluated.
