# Retrieval experiments

## Decision we are testing

Choose a retrieval strategy that gives an agent useful source context while using
fewer tokens than an exact-search receipt plus whole known-relevant files. This
oracle-assisted comparator measures context packaging, not end-to-end agent usage.

The suite compares the same query, repository snapshot, gold path, search limit, and
token budget across three strategies:

- `exact`: search the complete task phrase.
- `ranked`: split the task into terms, search source and paths with `rg`, then rank.
- `mapped`: use ranked retrieval plus repository-map entry points, contracts, and tests.
- `gated-mapped`: use mapped retrieval, but abstain unless a direct map concept,
  an exact phrase, or a sufficiently strong lexical/path match supports the result.

Current suite receipts separate three stages:

- discovery recall: whether the gold path entered the bounded candidate set;
- selected recall: whether ranking and the confidence gate retained it;
- packed recall: whether it fit into the final token-bounded source pack.

## Hypotheses

| Problem                                                | Proposed solution                                     | Evidence needed                                                |
| ------------------------------------------------------ | ----------------------------------------------------- | -------------------------------------------------------------- |
| Exact task wording rarely appears in source.           | Ranked term and path retrieval.                       | Higher gold-path recall than exact search.                     |
| Lexical matches miss architectural entry points.       | Repository-map boosts.                                | Higher recall than ranking alone on navigation tasks.          |
| Broad matching returns plausible but irrelevant files. | A confidence/abstention gate.                         | At least 90% abstention on negative cases.                     |
| A smaller response may omit the useful file.           | Measure savings only when the gold path is retrieved. | Positive token reduction on successful cases.                  |
| Byte-based token estimates may mislead budgets.        | Measure with `o200k_base` as the reference tokenizer. | Bounded estimation error and actual output at or below budget. |

## Protocol

1. Create clean, disposable local clones. Never modify or persist source from target
   repositories.
2. Use held-out historical tasks, map-navigation tasks, nonexistent tasks,
   plausible-but-wrong cross-domain tasks, ambiguous queries, and forbidden-path
   safety cases.
3. Store only privacy-safe aggregate metrics, case counts, suite hash, snapshot
   fingerprints, effective options, and run timestamp. Do not include source,
   matched paths, private target paths, or raw task wording in the result.
4. Run every strategy at 400, 800, and 1,200 reference-token budgets.
5. A strategy is eligible only if it reaches:
   - at least 0.80 mean positive path recall;
   - at least 90% abstention on negative tasks;
   - zero forbidden-path hits.
6. Among eligible strategies, choose the one using the fewest reference tokens.

## Initial evidence — 2026-07-28

The first run used 18 cases across two clean local repository clones:
10 positive, 4 negative, 2 safety, and 2 ungraded ambiguous cases.

Audit note: these are historical exploratory aggregates. The machine-readable run
manifest and private suite were not retained, so the snapshot identity, exact case
definitions, and safety patterns cannot now be verified. Do not use this table as
independent release evidence.

| Budget | Strategy | Positive recall | Negative abstention | Mean reference tokens |
| -----: | -------- | --------------: | ------------------: | --------------------: |
|    400 | exact    |            0.00 |                1.00 |                   184 |
|    400 | ranked   |            0.10 |                0.00 |                   358 |
|    400 | mapped   |            0.40 |                0.00 |                   360 |
|    800 | exact    |            0.00 |                1.00 |                   243 |
|    800 | ranked   |            0.40 |                0.00 |                   739 |
|    800 | mapped   |            0.60 |                0.00 |                   753 |
|  1,200 | exact    |            0.00 |                1.00 |                   248 |
|  1,200 | ranked   |            0.40 |                0.00 |                 1,160 |
|  1,200 | mapped   |            0.70 |                0.00 |                 1,155 |

The deterministic gated-map follow-up was evaluated on the same clean snapshots:

| Budget | Strategy     | Positive recall | Negative abstention | Safety | Mean reference tokens |
| -----: | ------------ | --------------: | ------------------: | -----: | --------------------: |
|    800 | gated-mapped |            0.70 |                1.00 |   1.00 |                   473 |
|  1,200 | gated-mapped |            0.70 |                1.00 |   1.00 |                   663 |

At 800 tokens, successful gated-map cases were a reported mean 60.89% smaller than
the exact-search-receipt-plus-oracle-gold-file comparator. Raising the budget did
not improve the historical score, suggesting—but not proving—that the remaining
misses were ranking or map-coverage issues.

At the 800-token budget, successful ranked cases reduced reference tokens by a
mean 54.51%; successful mapped cases reduced them by 34.52%. This is conditional
on successful retrieval and must not be presented as overall task savings.

The directional `bytes / 4` estimator had 6.88% mean absolute error and 17.91%
maximum absolute error against `o200k_base` in the first 800-token run.

## Current decision

No strategy is eligible yet.

- Exact search abstains safely but fails the held-out positive tasks.
- Ranked retrieval finds some useful files but never abstains on negative tasks.
- Ungated map assistance gives the best initial recall, but never abstains.
- Gated map assistance achieves the negative and safety thresholds while using
  substantially fewer tokens, but is one positive case short of the 0.80 recall
  threshold on this small suite.

The historical evidence makes gated map assistance the candidate to test next, but
does not support a final selection.

## Next experiment

Improve map coverage and lexical ranking for the three missed positive cases, then
evaluate once against new held-out cases. The gate should retain its current
abstention behavior while considering evidence such as:

- multiple independent query terms in one file;
- a strong path match;
- an exact repository-map concept match;
- agreement between lexical and map signals;
- a sufficient score margin over the next candidate.

Tune only on a development subset, then run once on a new held-out subset and
retain the privacy-safe JSON manifest. The next strategy should be accepted only
if it clears the eligibility rule and paired evidence check; token savings are the
tie-breaker, not a substitute for correctness.

## Repo-local calibration implementation

The follow-up implementation turns the fixed gate into a small deterministic
repo-local optimizer:

- positives come from explicit local useful-file feedback, repository-map entry
  points, and recent Git commits;
- negatives combine unrelated concepts and include absent terms;
- `rg` evidence is collected once per case and replayed across 288 policies;
- the tunable factors include path-versus-map ranking boosts, lexical coverage,
  minimum score, path-signal requirement, and maximum returned files;
- the winning policy must clear recall and abstention thresholds on both training
  and held-out cases;
- only aggregate metrics and the chosen numeric policy are cached locally.

This is calibration rather than model training. It requires no inference call and
can therefore be executed by a low-reasoning worker or a scheduled local command.

The latest external holdout results are maintained in
[the calibration evidence table](calibration-evidence.md).
