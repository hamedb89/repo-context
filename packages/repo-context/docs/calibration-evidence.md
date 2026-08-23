# Repo-local calibration evidence

This document records historical aggregate evidence and its audit status for
repo-local retrieval calibration. No target source, private paths, commit subjects,
or holdout queries are stored here.

The 2026-07-28 run is **not fully reproducible**: no machine-readable result,
suite hash, snapshot fingerprints, or effective-options manifest was retained
before the private suite and disposable snapshots were removed. The numbers remain
useful as exploratory observations, but they are not release-grade evidence.

## Historical-corpus contamination

A later source audit found two defects in the Git-history corpus used for calibration.
`historyCases` derived a query and gold paths from commit `C`, then evaluated retrieval
against the current working tree rather than `C^`. For a lexical retriever, vocabulary
introduced by the completed change can therefore appear in its own expected files.
`splitCases` also sorts hashed IDs rather than commit dates, so its train/validation split
is a deterministic shuffle, not a temporal holdout.

The internal diagnostics and policy fitting based on that corpus are consequently not
valid evidence of retrieval quality or calibration improvement. The small external
comparisons cannot rescue that claim: their fitted policies came from the contaminated
corpus, their raw artifacts were removed, and they were already underpowered. Preserve the
historical tables for audit context, but do not use them to support a product-effect claim.
A replacement corpus must evaluate each task against its parent-commit snapshot and keep
all Git-derived maps or relations strictly before the evaluation cutoff.

## Decision standard

A policy is eligible when it reaches all of:

| Metric                    | Required |
| ------------------------- | -------: |
| Positive gold-path recall |   ≥ 0.80 |
| Negative abstention       |   ≥ 0.90 |
| Forbidden-path safety     |     1.00 |

Token usage breaks ties between eligible policies. It does not compensate for
missed files or false-positive retrieval.

## Experiment 2026-07-28

### Hypothesis

A repository-specific confidence policy can improve recall over the fixed
gated-map policy without weakening negative abstention or forbidden-path safety.

### Setup

| Property                          | Value                                                            |
| --------------------------------- | ---------------------------------------------------------------- |
| Repository snapshots              | 2 clean disposable local clones                                  |
| Calibration corpus                | Repository-map concepts, recent Git history, synthetic negatives |
| Policies evaluated per repository | 96                                                               |
| Calibration output                | Numeric policy and aggregate metrics only                        |
| External holdout                  | 10 paraphrased positives, 4 negatives, 2 safety cases            |
| Ungraded ambiguity probes         | 2                                                                |
| Context budget                    | 800 `o200k_base` reference tokens                                |

The external holdout wording was not copied from the repository-map concept IDs or
Git commit subjects used to build the calibration corpus.

### Internal calibration diagnostics

Engine v1 counted a positive case as a hit when any expected path was selected.
These values are calibration diagnostics, not true mean path recall or independent
validation. Map-derived queries also reuse map concepts that retrieval itself can
read.

| Target       | Corpus | Train any-path hit rate | Validation any-path hit rate | Negative abstention | Outcome                       |
| ------------ | -----: | ----------------------: | ---------------------------: | ------------------: | ----------------------------- |
| Repository A |     30 |                   0.714 |                        0.600 |                1.00 | Rejected; fixed gate retained |
| Repository B |     34 |                   0.875 |                        1.000 |                1.00 | Adopted                       |

Repository B learned one change from the fixed policy: lexical coverage decreased
from `0.60` to `0.50`. Its other selected factors remained a minimum score of `8`,
a required path signal, and at most `8` files.

### External holdout

| Target       | Policy              | Positive recall | Negative abstention | Safety | Mean reference tokens |
| ------------ | ------------------- | --------------: | ------------------: | -----: | --------------------: |
| Repository A | Fixed gated map     |            0.20 |                1.00 |   1.00 |                   506 |
| Repository A | Calibrated/fallback |            0.20 |                1.00 |   1.00 |                   506 |
| Repository B | Fixed gated map     |            0.40 |                1.00 |   1.00 |                   456 |
| Repository B | Calibrated          |        **0.80** |                1.00 |   1.00 |                   544 |
| Combined     | Fixed gated map     |            0.30 |                1.00 |   1.00 |                   481 |
| Combined     | Calibrated/fallback |        **0.50** |                1.00 |   1.00 |                   525 |

Across successful positive cases, the combined calibrated/fallback policy reduced
reference tokens by a mean `71.93%` against the gold-file reading baseline.

### Placebo falsification rerun

We reran the held-out protocol on fresh clean snapshots and added a shuffled-label
control. The placebo rotates the positive gold paths before calibration, while the
real and placebo policies are evaluated on the same untouched external cases.

The old falsification runner reported thresholded positive-case success, not mean
path recall:

| Policy                          | Positive case success | Negative abstention | Safety | Mean reference tokens | Successful-case reduction | Mean / max estimator error |
| ------------------------------- | --------------------: | ------------------: | -----: | --------------------: | ------------------------: | -------------------------: |
| Fixed gated map                 |                  0.30 |                1.00 |   1.00 |                   479 |                    84.31% |             4.84% / 14.33% |
| Real calibration/fallback       |              **0.40** |                1.00 |   1.00 |                   558 |                    63.91% |             4.76% / 14.33% |
| Shuffled-label placebo/fallback |                  0.30 |                1.00 |   1.00 |                   479 |                    84.31% |             4.84% / 14.33% |

The old runner returned `survives-this-test` because the one-case improvement
exceeded its `0.05` margin. That decision rule was too permissive. A one-case net
advantage among ten cases has a paired one-sided sign-test value of `p = 0.50`, so
the audited verdict is `inconclusive`. Repository A rejected both learned policies;
Repository B adopted the real policy and rejected the placebo, making the placebo
result a fallback control rather than a strong test of a nonsense-trained winner.

Real calibration used `16.49%` more mean context than the fixed policy. Its
successful-case token reduction compares against an exact-search receipt plus
oracle gold whole files and is conditional on retrieving the expected file.

## Findings

| Evidence                                                                                          | Interpretation                                                                                             |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Repository B's historical score increased from 0.40 to 0.80.                                      | Not interpretable as a retrieval improvement because calibration used the contaminated Git-history corpus. |
| On fresh snapshots, real calibration passed one more case than fixed and shuffled-label fallback. | Underpowered and unreproducible; it cannot validate a policy fitted on the contaminated corpus.            |
| Negative abstention and safety were reported as 1.00.                                             | Only four negative and two safety cases were used; the original safety patterns cannot now be audited.     |
| Repository A's learned policy was rejected.                                                       | Held-out validation prevents a weak local policy from replacing the fallback.                              |
| A larger earlier context budget did not improve Repository A recall.                              | Its bottleneck is candidate ranking or map coverage, not gate tuning or token budget.                      |
| Combined recall remained below 0.80.                                                              | Calibration is promising, but not universally sufficient.                                                  |

## Current decision

Keep repo-local calibration as an opt-in experimental feature.

- The learning claim is not validated; existing historical calibration numbers are
  contaminated and must not be used as supporting evidence.
- Re-run only against a parent-snapshot, temporally separated corpus.
- Automatic adoption should not become the global default until the same experiment
  clears the decision standard across a larger and more varied repository set.
- The next technical experiment should tune candidate-ranking weights and improve
  map coverage; gate-only calibration cannot recover candidates that never rank.

## Falsification runner

The repository includes a reproducible placebo test:

```sh
repo-context bench falsify --suite /private/path/held-out-suite.json \
  --max-cases 40 --record-evidence --json
```

For each target, it calibrates once with real local labels and once with
non-overlapping rotated labels, then evaluates both policies against the supplied
held-out suite. The current runner distinguishes mean path recall from case
success, rejects safety cases without forbidden-path patterns, checks abstention
and safety per target, and uses a paired one-sided significance check. A
directional but underpowered result is `inconclusive`, not
`survives-this-test`.

The aggregate result also reports mean reference-token volume, successful-positive
token reduction against the exact-search-plus-oracle-gold-file comparator, and the
error of the fast `UTF-8 bytes / 4` estimate against `o200k_base`. It includes a
timestamp, effective options, suite hash, run fingerprint, and opaque snapshot
fingerprints so a future result can be audited without retaining private source.
With `--record-evidence`, that result is saved beneath the configured ignored
benchmark artifact directory.

## Caveats

- Two repositories and ten positive holdout cases are not enough for a general
  product claim.
- The historical raw suite, per-case result, and snapshot identities were not
  retained.
- Git-history changed files are useful weak labels, not guaranteed semantic truth.
- The holdout was manually labeled and can contain judgment error.
- Current calibration tunes gate factors, not lexical, path, and map scoring
  weights.
- The percentages measure retrieval and reference-token volume, not complete
  end-to-end agent task success.
