# Evidence plan for repo-context retrieval

## Why this exists

This repository implements bounded repository-context retrieval with abstention, and
its documentation reports strong results. Those results are currently unreproducible:
the private evaluation suite and the disposable repository clones that produced them
were deleted (`docs/retrieval-experiments.md:56`, `docs/calibration-evidence.md:9`).
The only suite file left in the tree is `examples/evaluation-suite.example.json`, whose
target root is the placeholder string `/path/to/clean-snapshot`.

The single recorded usage entry claims 17,747 tokens saved. That figure is computed in
`src/usage.js` as *(tokens in the entire repository) − (tokens in the receipt)*. Nobody
reads an entire repository to answer one question, so the comparison is against a
baseline no user would ever incur.

The engineering is in reasonable shape. The evidence is not. This plan generates
evidence cheaply, in an order where each stage can end the work before the next one
starts.

## What is already known, and how far to trust it

**The measurement instrumentation already exists.** Recall is recorded separately after
discovery, after the gate, and after packing (`src/ab-benchmark.js:107-109`), and both
runners aggregate all three (`src/evaluation-suite.js:171-179`,
`src/falsification-suite.js:104-115`). What the pass/fail rules use is only the final
number, so the stage-wise diagnosis is collected and then discarded.

**Human-free test cases already exist too.** `historyCases` in `src/calibration.js:192`
turns each commit subject into a query and that commit's changed files into gold paths.
It currently feeds policy fitting only. `splitCases` (`src/calibration.js:356`) splits by
index against reverse-chronological `git log` output, so validation is the newest 20% and
training is older — the correct temporal direction.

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
1. Define the realistic counterfactual: what an agent does without the tool. Use two or
   three targeted searches plus three whole-file reads as the default shape, and make the
   file count configurable.
2. Add that as a second baseline alongside the existing one rather than replacing it, so
   historical entries stay interpretable. The result already carries a versioned label —
   `baseline: 'configured-search-roots-v1'` (`src/usage.js:52`) — so follow that
   convention and emit both under one `baselines` object rather than inventing a parallel
   field.
3. Recompute every published savings number against the new baseline and annotate which
   baseline each figure uses.

**Acceptance.** A usage entry reports savings against both baselines, and no document
quotes a savings percentage without naming its baseline.

**Kill gate.** If savings against the realistic baseline are negative or near zero, stop
and reconsider the premise before doing anything else.

**Estimated size.** Half a day. No new dependencies, no new experiments.

---

## Stage 1 — Build a corpus nobody hand-wrote

**Goal.** A reusable, honest evaluation corpus across repositories of different sizes.

**Why.** Every fixture problem in the existing notes comes from one person writing both
the question and the answer. Commit history supplies both with no human in the loop, and
the code to extract it already exists.

**Files.** `src/calibration.js` (`historyCases`, `splitCases`), a new corpus-builder
module, and a new CLI subcommand alongside the existing `bench` commands in `src/cli.js`.

**Steps.**
1. Extract the case-derivation logic from `historyCases` so it can run against an
   arbitrary repository path with an explicit commit limit, rather than only the
   configured context.
2. Add a builder that takes a list of repository URLs and a date cutoff, clones each into
   a disposable directory, and emits a suite file in the existing `version: 1` format
   validated by `src/evaluation-suite.js:18`.
3. Split by date, not by index: commits strictly before the cutoff become the tuning
   corpus, commits on or after it become the evaluation corpus. Record the cutoff in the
   suite file.
4. Filter out commits that touch more than a handful of files — bulk refactors and merges
   produce gold sets that are mostly noise. Make the threshold a parameter and record it.
5. Choose at least three target repositories at deliberately different scales: roughly 50
   source files, roughly 500, and roughly 5,000. Prefer repositories with descriptive
   commit subjects.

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

**Why.** Mean positive recall sits below 0.80 (`docs/calibration-evidence.md:112`) and
nobody has decomposed that number. Everything downstream depends on which stage is
responsible. This is the highest information-per-hour step in the plan.

**Files.** `src/ab-benchmark.js` (already computes the three stage recalls),
`src/evaluation-suite.js`, `src/falsification-suite.js`.

**Steps.**
1. For each positive case where a gold path never reaches the pack, classify it into
   exactly one bucket:
   - **not discovered** — absent from `diagnostics.discoveredPaths`
   - **gate rejected** — present in discovered, absent from `diagnostics.selectedPaths`
   - **out-ranked** — present in selected, but beyond `maximumFiles`
   - **budget dropped** — present in selected and within the cap, but not in
     `pack.snippets`
2. Emit the four counts per repository and per budget as a first-class field in the suite
   result, next to the existing recall means.
3. Add the derived headroom figure explicitly:
   `selected recall − packed recall`. It is currently a subtraction a reader has to do by
   hand from `meanPositiveSelectedRecall` and `meanPositivePathRecall`.
4. Run at budgets 400, 800, and 1200 to match the budgets already used elsewhere.

**Implementation traps.** All three of these produce plausible-looking wrong answers
rather than errors, so check them before trusting a histogram.

*The diagnostics object does not survive serialization.* `createContextPack` attaches it
with `Object.defineProperty(..., { enumerable: false })` (`src/context-pack.js:156-162`).
That is deliberate — `src/ab-benchmark.js:76` runs `JSON.stringify` over the pack to count
tokens, and diagnostics must not inflate that count. The consequence is that the property
is silently dropped by `JSON.stringify`, object spread, `structuredClone`, and any worker
or cache boundary. If it goes missing, `src/ab-benchmark.js:108-109` falls back to
`packPaths`, which makes discovery recall, selected recall, and packed recall identical —
and the histogram then reports zero *not discovered* and zero *gate rejected* failures,
attributing everything to ranking and budget. Assert `pack.diagnostics` is present and
fail loudly if it is not. Never let that fallback run during this stage.

*`truncated` is not the budget signal.* It is `snippets.length < candidateCount`
(`src/context-pack.js:67`), which is equally true when a file was skipped as unreadable
(lines 129-131). Derive *budget dropped* from selected paths minus packed paths, then
subtract `coverage.skippedUnreadableFiles` (`src/context-pack.js:65`) — that field is
enumerable and does survive serialization.

*The two runners already disagree on abstention scale.* `abstentionRate` is a percentage
in `src/evaluation-suite.js:184`; `negativeAbstention` is a fraction in
`src/falsification-suite.js:119`. Each file is internally consistent. Match whichever one
you are editing; do not unify them as a side quest.

**Acceptance.** A single command prints, per repository size and budget, four bucket
counts that sum to the number of positive failures, plus the headroom figure.

**Kill gate for all reranking work.** If the *budget dropped* bucket is near zero on the
largest repository at the default budget of 800 (`src/context-pack.js:86`), then no
post-gate reranker — local model, cloud model, or heuristic — can change the output.
Close out that line of work rather than falsifying variants of it one at a time.

**Estimated size.** One afternoon once Stage 1 exists.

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

**Kill gate.** If expected total tokens including misses exceeds the realistic baseline,
the tool is not saving anything at current recall, and recall — not packing — is the only
thing worth working on.

**Estimated size.** Half a day for the approximation.

---

## Stage 5 — Reranking, only if Stage 2 says so

Do not start this unless the *budget dropped* bucket from Stage 2 is materially non-empty
on a large repository at a realistic budget.

**If it is, try the one-word fix before anything else.** The packing loop `break`s on the
first candidate that overflows the budget instead of skipping it and trying the next
(`src/context-pack.js:143`). A single oversized file early in the ordering therefore halts
packing entirely, even when several smaller candidates behind it would have fit. Changing
`break` to `continue` — with a bound so one very large file cannot make the loop scan
every remaining candidate — attacks exactly the same bucket as a reranker, adds no
latency, and costs an afternoon to measure. It also partly substitutes for reordering:
if the cause of a drop is one fat file rather than a bad ranking, no reranker fixes it and
this does. Measure this arm first and re-run the Stage 2 histogram against it. Only if the
bucket is still material afterwards does anything below apply.

If it survives that, gate the remaining work on latency before touching accuracy. Exploratory timings in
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
`pairedEvidenceInsufficient` fires if *either* control fails
(`src/falsification-suite.js:279-280`), so calibration needs five clean discordant wins
against fixed-gated *and* five against the placebo, not five overall. **And the sign test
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

Stages 0 through 2 total roughly two days, need no new model, no new infrastructure, and
no private data — and they answer more than the full evaluation currently proposed
anywhere in these documents. Run them in order. Stop at the first kill gate that fires.

| Stage | Output | Can end the project? |
|---|---|---|
| 0 — realistic baseline | Savings figures against a counterfactual users actually incur | Yes, if savings vanish |
| 1 — history corpus | Reusable cases across three repository sizes, zero hand-authored | Yes, if too few cases survive |
| 2 — failure histogram | Four bucket counts and the packing headroom figure | Yes, for all reranking work |
| 3 — ablation | Per-signal recall contribution; gate-versus-ranker redundancy | No — redirects effort |
| 4 — re-query rate | Expected tokens per task including misses | Yes, if the tool nets negative |
| 5 — reranking | Only reached if Stage 2 and a latency budget both permit | — |
