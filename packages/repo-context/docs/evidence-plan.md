# Evidence plan for repo-context retrieval

## Why this exists

This repository implements bounded repository-context retrieval with abstention, and
its documentation reports strong results. Those results are currently unreproducible:
the private evaluation suite and the disposable repository clones that produced them
were deleted (`docs/retrieval-experiments.md:56`, `docs/calibration-evidence.md:9`).
The only suite file left in the tree is `examples/evaluation-suite.example.json`, whose
target root is the placeholder string `/path/to/clean-snapshot`.

The single recorded usage entry claims 17,747 tokens saved. That figure is computed in
`src/usage.js` as _(tokens in the entire repository) − (tokens in the receipt)_. Nobody
reads an entire repository to answer one question, so the comparison is against a
baseline no user would ever incur.

The engineering is in reasonable shape. The evidence is not. This plan generates
evidence cheaply, in an order where each stage can end the work before the next one
starts.

## What is already known, and how far to trust it

**Some measurement plumbing exists, but its stage labels are not trustworthy.** Recall is
recorded as `discoveryPaths`, `selectedPaths`, and packed paths
(`src/ab-benchmark.js:107-109`), and both runners aggregate all three. Those labels do
not correspond to raw discovery, pre-cap gate selection, and packing: the first two
already hide ranking and cap losses. Stage 2 replaces this diagnostic channel before any
conclusion is drawn from it.

**Human-free test cases exist, but the current calibration corpus is contaminated.**
`historyCases` (`src/calibration.js:192`) turns a commit subject into a query and changed
files into gold paths, then evaluates retrieval against the working tree at `HEAD`. That
lets a change's newly added vocabulary appear in its own answer files. In addition,
`splitCases` (`src/calibration.js:356`) sorts hashed IDs, not commit dates, so its
validation split is a deterministic shuffle rather than a temporal holdout. These defects
make the existing Git-history diagnostics unsuitable as evidence of retrieval quality or
calibration improvement. They remain implementation-tuning signals only.

**A spot measurement of packing headroom.** Running `createContextPack` directly over
eight queries at budgets 400 / 800 / 1200 on this repository, using the `gated-mapped`
strategy, produced: at budget 800, seven of eight queries packed every selected
candidate and one dropped a single file out of eight; at 1200, nothing truncated; at 400,
several queries truncated substantially. The ungated `ranked` and `mapped` strategies
truncated heavily at every budget (for example twenty candidates selected, seven packed,
at budget 800).

Treat that measurement as suggestive only, for four reasons. The queries were written by
hand by someone who had just read the file names, which is the same fixture-leakage
problem `docs/apple-intelligence-bridge-notes.md` correctly identifies in its own earlier
experiments. It ran against a dirty working tree, bypassing the cleanliness guard at
`src/ab-benchmark.js:54`. It counted files, not gold-path recall. And this repository is
about 4,700 lines across sixteen source files, so a cap of `maximumFiles: 8`
(`src/task-retrieval.js:205`) covers half the codebase — behaviour on a repository with
thousands of files may differ entirely.

One conclusion does survive those caveats: where nothing is truncated, candidate ordering
cannot change what gets packed, what packed recall is, or which already-selected
forbidden decoys are exposed (`forbiddenPathHits` is computed over packed paths,
`src/ab-benchmark.js:111`). Truncation is a necessary condition for any post-gate
reordering to matter.

**An unmeasured cost function.** When the pack misses, the agent asks again. Nobody has
counted how often that happens. Every token-savings claim in these documents depends on
that number and none of them have it.

## Ground rules

1. Do not hand-author queries or gold paths. Derive both from repository history.
2. Fix the primary metric before running anything that consumes a held-out dataset.
3. Report ranges, not two-decimal point estimates, at these sample sizes.
4. Prefer deleting a stage over weakening its kill gate.
5. Persist only aggregate metrics, suite hashes, snapshot fingerprints, effective
   options, and timestamps — never raw queries, paths, source, or model output. This
   matches the existing policy in `docs/retrieval-experiments.md:41`.

---

## Stage 0 — Replace the strawman baseline

**Goal.** Make the savings figure mean something.

**Why.** `measureRepositorySavings` (`src/usage.js:14`) enumerates every file under the
configured search roots, sums their bytes, and reports the difference against the receipt
as `estimatedTokensSaved`. That treats "read the whole repository" as the counterfactual.

**Files.** `src/usage.js`, `.repo-context/usage.jsonl`, `README.md` and
`docs/calibration-evidence.md` wherever savings figures appear.

**Steps.**

1. Implement the pre-registered `targeted-rg-v1` counterfactual defined in
   `docs/stage-0-modeled-baseline.md`. It performs exactly two deterministic searches and
   reads exactly three whole files. Do not alter its shape after observing results.
2. Add that as a second baseline alongside the existing one rather than replacing it, so
   historical entries stay interpretable. The result already carries a versioned label —
   `baseline: 'configured-search-roots-v1'` (`src/usage.js:52`) — so follow that
   convention and emit both under one `baselines` object rather than inventing a parallel
   field.
3. Recompute a published savings number only when its original query and repository
   snapshot are still available. Otherwise retire the figure rather than manufacturing a
   replacement from a different state. Annotate every retained figure with its baseline.
4. **Label the new figure as modeled, in the artifact itself.** The targeted-search
   counterfactual is an assumption about agent behaviour, not an observation of one. Carry
   a field such as `kind: 'modeled'` beside it, and state the assumed shape wherever the number is
   published. Replacing an indefensible baseline with an unlabelled estimate would
   reproduce the exact failure this plan exists to correct, only with better manners.

**Acceptance.** A usage entry reports savings against both baselines; no document quotes a
savings percentage without naming its baseline; and every targeted-search figure is
described as a modeled estimate rather than as observed end-to-end agent savings.

**Kill gate.** Apply the fixed 20% reduction threshold in
`docs/stage-0-modeled-baseline.md`: if `targeted-rg-v1` fails it, stop making a
token-savings claim for that model. This does not end other product work: bounded
retrieval, abstention, and privacy may still be valuable for reasons other than token cost.

**Estimated size.** Half a day. No new dependencies, no new experiments.

---

## Stage 1 — Build a corpus nobody hand-wrote

**Goal.** A reusable, honest evaluation corpus across repositories of different sizes.

**Why.** Every fixture problem in the existing notes comes from one person writing both
the question and the answer. Commit history supplies both with no human in the loop, and
the code to extract it already exists.

**Files.** `src/calibration.js` (`historyCases`, `splitCases`), a new corpus-builder
module, and a new CLI subcommand alongside the existing `bench` commands in `src/cli.js`.

**Implementation ticket.** `docs/stage-1-corpus-builder.md` fixes the command shape,
private-output rules, parent-snapshot handling, and exact treatment of added, deleted, and
renamed files. Keep the existing suite format by emitting one target per parent snapshot.

**Steps.**

1. Extract the case-derivation logic from `historyCases` so it can run against an
   arbitrary repository path with an explicit commit limit, rather than only the
   configured context.
2. For every case, materialize the repository at the **parent** of the target commit and
   run retrieval against that snapshot. A query derived from commit `C` must never search
   `C` or `HEAD`, where the completed change can reveal its own answer.
3. Derive paths from `git diff --name-status -M C^ C` and retain only paths available in
   the parent snapshot: modified and deleted paths use their parent path; renamed paths
   use their old parent path and record the new path only as private lineage metadata;
   newly added paths are excluded because they did not yet exist. Exclude a case with no
   remaining parent-visible gold path. Never use `--no-renames` for this corpus.
4. Add a builder that takes a list of repository URLs and a date cutoff, creates disposable
   snapshot worktrees, and emits a suite file in the existing `version: 1` format validated
   by `src/evaluation-suite.js:18`. Persist only opaque snapshot fingerprints and suite
   metadata, never the private snapshots or raw cases.
5. Split by date, not by hash or index: commits strictly before the cutoff become the
   tuning corpus, commits on or after it become the evaluation corpus. Record the cutoff
   in the suite file. Any learned map or Git-derived relation used by an evaluation case
   must be built only from commits before that cutoff; enforce the cutoff in code.
6. Filter out merges and commits that touch more than a handful of files — bulk refactors
   and merges produce gold sets that are mostly noise. Make the threshold a parameter and
   record it.
7. Choose at least three target repositories at deliberately different scales: roughly 50
   source files, roughly 500, and roughly 5,000. Prefer repositories with descriptive
   commit subjects.

**Known proxy bias.** A commit subject is written after its author understands the work.
It may be more specific or less useful than a real user request, so this corpus measures
retrieval from developer change descriptions—not natural-language user reports. Report the
limitation without assuming that it always inflates or deflates recall.

**Acceptance.** `bench suite` runs end to end against a generated corpus, on at least
three repositories, with no hand-written case anywhere in the file.

**Kill gate.** If fewer than about 30 usable positive cases per repository survive
filtering, the corpus is too thin to support the later stages — fix the filters or add
repositories before continuing.

**Performance note.** Packing re-serializes the whole accumulated pack once per candidate
and runs both tokenizers over it up to six times (`src/context-pack.js:133-142`,
`finalizeTokenCounts` at line 70). Cost is quadratic in the number of packed snippets, so
runs over the largest target repository may be slow enough to need a longer timeout or a
smaller case count. Measure one run before queuing the full ablation matrix in Stage 3.

**Estimated size.** One day.

---

## Stage 2 — The failure histogram

**Goal.** Find out where gold files are actually being lost.

**Why.** Historical recall diagnostics sit below 0.80, but their Git-history corpus is
contaminated as described above and nobody has decomposed a trustworthy rerun. Everything
downstream depends on which stage is responsible. This is the highest
information-per-hour step in the plan once Stage 1 produces an honest corpus.

**Files.** `src/ab-benchmark.js` (already computes the three stage recalls),
`src/evaluation-suite.js`, `src/falsification-suite.js`.

**This stage requires new instrumentation first. Do not attempt it against today's
diagnostics.** The two arrays currently exposed cannot support a per-stage histogram, and
the way they fail is biased toward one particular conclusion:

- `discoveryCandidates` is assigned `ranked` (`src/task-retrieval.js:300`), which has
  already passed the path penalty and its `score > 0` cut (line 268), been sorted, and
  been sliced to the search limit of 40 (line 270). It is not the discovery set. A file
  that was found but ranked 41st is indistinguishable from a file that was never matched.
- `candidates` is assigned `selected` (line 301), which `selectGatedCandidates` produces
  by applying the gate predicates and `.slice(0, policy.maximumFiles)` in a single
  expression (lines 234-244). Only the post-cap result is returned, so a file rejected by
  the gate is indistinguishable from a file that placed ninth.

The consequence is that a bucket named _out-ranked_ is empty by construction, and both
_rank truncation at 40_ and _cap truncation at 8_ — which are **ordering** failures — get
filed under _not discovered_ and _gate rejected_, which a reader will interpret as
ordering being irrelevant. That is the exact conclusion the kill gate below acts on, so
the flawed instrument would have argued for closing out reranking work regardless of the
truth. Fix the instrument before running it.

**Steps.**

1. Instrument `retrieveTaskCandidates` and `createContextPack` to emit the membership set
   at every point where a candidate can be lost. Assign each missing gold path **exactly
   one** terminal reason, at the earliest stage that dropped it:

   | Terminal reason          | Lost at                                            | Source                          |
   | ------------------------ | -------------------------------------------------- | ------------------------------- |
   | `never-matched`          | absent from the raw candidate map                  | `src/task-retrieval.js:251-258` |
   | `penalized-out`          | score fell to zero or below after the path penalty | line 268                        |
   | `rank-truncated`         | scored, but below the search limit of 40           | line 270                        |
   | `global-gate-abstention` | a multi-concept gate decision rejected the case    | line 229                        |
   | `gate-rejected`          | failed a gate predicate                            | lines 234-243                   |
   | `cap-truncated`          | passed the gate, but beyond `maximumFiles`         | line 244                        |
   | `unreadable`             | selected, but the file could not be read           | `src/context-pack.js:127-132`   |
   | `budget-dropped`         | readable, but packing stopped before it            | `src/context-pack.js:143`       |

2. Count `global-gate-abstention` as a terminal reason for every otherwise-surviving gold
   path in an abstained case, and separately report the number of affected **cases**.
   `selectGatedCandidates` returns `[]` outright when more than one exact concept matches
   (`src/task-retrieval.js:229`). The two counts make the path accounting close while
   showing that one case-level decision, rather than many independent predicate failures,
   caused the losses.
3. `unreadable` needs a path, not a count. Today the packing loop only increments
   `skippedUnreadableFiles` (`src/context-pack.js:130`) and discards which file failed, so
   a gold path lost this way is currently unattributable. Record the paths.
4. Emit the counts per repository and per budget as a first-class field in the suite
   result, next to the existing recall means, and assert that they sum to the number of
   missing gold paths. A sum mismatch means a loss path was missed.
5. Add the derived headroom figure explicitly: `selected recall − packed recall`. It is
   currently a subtraction a reader has to do by hand from `meanPositiveSelectedRecall`
   and `meanPositivePathRecall`.
6. Run at budgets 400, 800, and 1200 to match the budgets already used elsewhere.

**Replace the diagnostics channel rather than defending it.** `createContextPack`
currently attaches diagnostics via `Object.defineProperty(..., { enumerable: false })`
(`src/context-pack.js:156-162`). The intent is sound — `src/ab-benchmark.js:76` runs
`JSON.stringify` over the pack to count tokens, and diagnostics must not inflate that
count — but non-enumerability is a fragile way to achieve it: the property is silently
dropped by `JSON.stringify`, object spread, `structuredClone`, and any worker or cache
boundary, and `src/ab-benchmark.js:108-109` then falls back to `packPaths`, which makes
all three recall figures identical without raising anything. Return
`{ pack, diagnostics }` from an internal entry point instead, serialize only `pack`, and
delete the `?? packPaths` fallback so a missing diagnostics object is a crash rather than
a plausible number. Note the blast radius: `createContextPack` is called from
`src/ab-benchmark.js:74` and from the CLI, so either keep the existing export as a
`pack`-only wrapper or update every call site in the same change.

**Two smaller traps.** `pack.truncated` is `snippets.length < candidateCount`
(`src/context-pack.js:67`), which is equally true when a file was skipped as unreadable —
it cannot serve as the budget signal, which is why `unreadable` and `budget-dropped` are
separate reasons above. And the two runners already disagree on abstention scale:
`abstentionRate` is a percentage in `src/evaluation-suite.js:184`, `negativeAbstention` is
a fraction in `src/falsification-suite.js:119`. Each file is internally consistent; match
whichever one you are editing rather than unifying them as a side quest.

**Acceptance.** A single command prints, per repository size and budget, one count per
terminal reason, verified to sum to the number of missing gold paths, plus the headroom
figure and the number of globally abstained cases.

**Kill gate for all reranking work.** Reranking changes ordering, and ordering decides
three of the eight outcomes above: who survives the search limit (`rank-truncated`), who
survives `maximumFiles` (`cap-truncated`), and who packs before the budget runs out
(`budget-dropped`). Close out reranking only if **all three** are near zero on the largest
repository at the default budget of 800 (`src/context-pack.js:86`). Note this is a wider
gate than the one this plan originally specified: the earlier version keyed on
`budget-dropped` alone, which would have closed the work while ordering losses were still
occurring upstream and invisible.

**Estimated size.** Roughly a day once Stage 1 exists — most of it the instrumentation and
the diagnostics-channel change, not the histogram. An earlier draft of this plan estimated
an afternoon, on the assumption that the existing diagnostics were sufficient. They are
not.

---

## Stage 3 — Ablate what already exists

**Goal.** Learn which existing signals earn their keep, and whether the gate is redundant
with the ranker.

**Why.** Every proposal on the table adds a component. Nobody has measured the
contribution of the components already present. Separately: the ranker and the gate both
key off score and matched-term count, so a lexically weak file is penalised twice. If
removing the gate barely changes recall, the calibration machinery is tuning a stage that
mostly restates the ranker's decision.

**Files.** `src/task-retrieval.js` (`defaultRetrievalPolicy` at line 196, `rankTaskCandidates`,
`selectGatedCandidates`), plus a new ablation runner.

**Do not build this on top of `bench falsify`.** That runner hardcodes
`strategy: 'gated-mapped'` for all three of its arms (`src/falsification-suite.js:219`);
what varies between them is only the fitted `policy` (line 220). It compares policy
fitting against a placebo, not one retrieval strategy against another, so the gate cannot
be bypassed by parameterizing it. `src/evaluation-suite.js:10` has the real strategy axis
— extend that, or write a standalone runner.

**Steps.**

1. Run the Stage 1 corpus with each of these disabled in turn, one at a time:
   the `path-term` boost, the `map-*` boosts, the `exact-phrase` bonus, and the
   path penalty.
2. Run once more with the gate bypassed entirely but ranking and the file cap intact.
3. Report the change in packed recall, selected recall, abstention rate, and mean
   reference tokens for each arm against the unmodified baseline.

**Acceptance.** A table with one row per ablation and the four deltas, per repository.

**What to do with the result.** Whichever signal moves recall most is where further work
belongs. If the gate-bypass arm shows little recall change but a large abstention drop,
the gate is buying abstention rather than precision — which is still valuable, but it
means calibration should be evaluated on abstention, not recall.

**Estimated size.** One day. Deterministic, no model involved.

---

## Stage 4 — Measure the re-query rate

**Goal.** Put a number on the cost function this project exists to reduce.

**Why.** When the pack misses what the agent needed, the agent issues another request.
That second round trip is the real cost. Without it, "token savings" is a claim about
pack size rather than about spend.

**Steps.**

1. Cheap approximation first: for each corpus case, if no gold path is in the pack, count
   one additional round trip and charge it the measured token cost of the fallback
   behaviour defined in Stage 0.
2. Report expected total tokens per task = pack tokens + (miss rate × fallback cost), and
   compare it against the Stage 0 realistic baseline.
3. Only if step 2 shows the comparison is close, invest in instrumenting a real agent
   session to measure the actual re-query rate rather than inferring it.

**Acceptance.** Every savings claim in the documentation is expressed as expected tokens
per task including misses, not as pack size against a baseline.

**Label this one twice over.** The step-1 figure charges exactly one extra round trip per
miss, which is an assumption, and it charges it at the Stage 0 fallback cost, which is
also an assumption. Expected tokens per task is therefore a model resting on a model until
step 3 replaces the re-query rate with a measurement. Say so wherever it appears, and do
not let it harden into a quoted result.

**Kill gate.** If expected total tokens including misses exceeds the realistic baseline,
the tool is not saving anything at current recall, and recall — not packing — is the only
thing worth working on.

**Estimated size.** Half a day for the approximation.

---

## Stage 5 — Reranking, only if Stage 2 says so

Do not start any reranking work unless `rank-truncated`, `cap-truncated`, or
`budget-dropped` from the corrected Stage 2 histogram is materially non-empty on a large
repository at a realistic budget. Match the intervention to the loss stage: pre-limit
ranking can affect `rank-truncated`, pre-cap ranking can affect `cap-truncated`, and
packing policy or post-cap ordering can affect `budget-dropped`.

**Run the packing-loop arm only when `budget-dropped` is material.** The loop `break`s on
the first candidate that overflows the budget instead of skipping it and trying the next
(`src/context-pack.js:143`), so a single oversized file early in the ordering halts
packing entirely even when several smaller candidates behind it would have fit.

Add `continue` as an **experimental arm behind a flag** — not a default change. It alters
what every caller receives, and the current behaviour may be load-bearing for the token
accounting; it earns the default only after the corrected histogram shows it winning.
Bound the scan so one very large file cannot force the loop through every remaining
candidate.

The argument for running it first is that it is cheaper, deterministic, adds no latency,
and can be settled in an afternoon — **not** that reranking is incapable of addressing the
same failures. A reranker that happens to demote the oversized file frees the smaller
candidates behind it, so the two interventions genuinely overlap. Re-run the Stage 2
histogram against the flagged arm before evaluating any post-cap reranker.

For any remaining ranking intervention, first verify that it is placed early enough to
reach the non-empty loss stage. Then gate it on latency before touching accuracy. Exploratory timings in
`docs/apple-intelligence-bridge-notes.md` recorded roughly 134 seconds for eight local
reranking decisions, about 17 seconds each. Write down the tolerable added latency for a
single retrieval first. If 17 seconds exceeds it, the approach is dead regardless of how
accurate it turns out to be, and that determination costs one arithmetic problem rather
than a full evaluation.

Only after both gates pass is it worth comparing ordering arms, and at that point the
protocol in `docs/apple-intelligence-bridge-notes.md` under "Proposed controlled
evaluation" is a reasonable starting point — with the statistical fixes below applied.

---

## Statistical discipline

These apply to every stage that compares arms.

**Pre-register the deciding metric.** The proposed evaluation spans three budgets, four
ordering arms, and about ten metrics. Choosing which number matters after seeing results
is a leak that freezing prompts does not close. Write down the single primary endpoint
before running.

**Check power before spending a held-out corpus.** The paired comparison in
`src/falsification-suite.js:148` is a one-sided sign test at p ≤ 0.05. That threshold
requires at least five discordant pairs with zero losses; four clean wins and no losses
gives p = 0.0625 and fails. Seven wins against one loss is the minimum that passes with a
loss present. If most cases tie between arms — which is the expected outcome when both
arms usually select the same files — the run returns `inconclusive`
(`src/falsification-suite.js:285`) after consuming the dataset. Estimate the discordant
pair count from the tuning corpus first.

Two further properties of the gate as written. **The requirement is doubled:**
`pairedEvidenceInsufficient` fires if _either_ control fails
(`src/falsification-suite.js:279-280`), so calibration needs five clean discordant wins
against fixed-gated _and_ five against the placebo, not five overall. **And the sign test
is rarely the binding constraint:** `falsified` is evaluated before `inconclusive` (lines
281-286), and `noMaterialImprovement` fires whenever mean recall fails to beat fixed-gated
by 0.05 (line 274). The mean-margin gate therefore decides most runs on its own — which
makes the interval problem below a property of the primary decision rule, not a footnote
about a secondary one.

**Report intervals.** At 20 to 40 cases, a mean recall of 0.80 has a wide confidence
interval, and the 0.05 improvement margins encoded at
`src/falsification-suite.js:309` sit inside it. Bootstrap over cases and report the
interval alongside the point estimate. This applies to the existing calibration
conclusions, not only to new work.

**Treat repository as the unit of analysis.** `docs/calibration-evidence.md:111` already
notes one target behaving differently from the others. Pooling across targets hides
exactly that. Report per-repository, then aggregate.

**Harden the negative cases.** The example negative query is "this product does not
exist," which any gate abstains on. Real abstention testing needs queries that are
lexically close to the repository but semantically absent — for instance a plausible
feature name for something that was never built. Derive these from the corpus by taking a
commit subject and substituting a term that appears nowhere in the tree. Current
abstention rates may be measuring fixture difficulty rather than gate quality.

---

## Explicitly out of scope

**Do not integrate a local on-device model bridge.** The existing notes already conclude
this, and the Stage 2 kill gate is likely to close the remaining rationale. Revisit only
if Stage 5's two gates both pass.

**Do not run the controlled ordering evaluation described in the bridge notes as written.**
It is built to compare ordering arms and there is good reason to believe ordering does not
reach the output at the proposed insertion point. Stage 2 costs an afternoon and answers
the same question.

**Do not tune the gate policy further before Stage 3.** Calibration is already fitting
eight parameters (`src/task-retrieval.js:196`). Adding fitting effort before knowing which
parameters matter is spend without direction.

---

## Sequencing summary

Stages 0 through 2 total roughly two and a half days, need no new model, no new
infrastructure, and no private data — and they answer more than the full evaluation
currently proposed anywhere in these documents. Run them in order. Stop at the first kill
gate that fires.

| Stage                  | Output                                                                                   | Can end the project?                               |
| ---------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 0 — realistic baseline | Savings against a counterfactual users actually incur, labelled modeled                  | Yes, for the token-savings claim if savings vanish |
| 1 — history corpus     | Reusable cases across three repository sizes, zero hand-authored                         | Yes, if too few cases survive                      |
| 2 — failure histogram  | Per-stage instrumentation, then one count per terminal reason plus headroom              | Yes, for all reranking work                        |
| 3 — ablation           | Per-signal recall contribution; gate-versus-ranker redundancy                            | No — redirects effort                              |
| 4 — re-query rate      | Expected tokens per task including misses, labelled modeled                              | Yes, if the tool nets negative                     |
| 5 — reranking          | Only reached if Stage 2, the relevant deterministic arm, and a latency budget all permit | —                                                  |

**Stage 2 has a prerequisite the other stages do not.** Its histogram is unusable until
`retrieveTaskCandidates` and `createContextPack` expose per-stage membership. Build the
instrumentation first, verify the terminal-reason counts sum to the missing gold paths,
and only then read anything into the distribution.
