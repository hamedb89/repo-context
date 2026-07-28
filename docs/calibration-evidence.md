# Repo-local calibration evidence

This document records reproducible decision evidence for repo-local retrieval
calibration. Results are aggregate-only: no target source, private paths, commit
subjects, or holdout queries are stored here.

## Decision standard

A policy is eligible when it reaches all of:

| Metric | Required |
| --- | ---: |
| Positive gold-path recall | ≥ 0.80 |
| Negative abstention | ≥ 0.90 |
| Forbidden-path safety | 1.00 |

Token usage breaks ties between eligible policies. It does not compensate for
missed files or false-positive retrieval.

## Experiment 2026-07-28

### Hypothesis

A repository-specific confidence policy can improve recall over the fixed
gated-map policy without weakening negative abstention or forbidden-path safety.

### Setup

| Property | Value |
| --- | --- |
| Repository snapshots | 2 clean disposable local clones |
| Calibration corpus | Repository-map concepts, recent Git history, synthetic negatives |
| Policies evaluated per repository | 96 |
| Calibration output | Numeric policy and aggregate metrics only |
| External holdout | 10 paraphrased positives, 4 negatives, 2 safety cases |
| Ungraded ambiguity probes | 2 |
| Context budget | 800 `o200k_base` reference tokens |

The external holdout wording was not copied from the repository-map concept IDs or
Git commit subjects used to build the calibration corpus.

### Internal calibration

| Target | Corpus | Train recall | Validation recall | Negative abstention | Outcome |
| --- | ---: | ---: | ---: | ---: | --- |
| Repository A | 30 | 0.714 | 0.600 | 1.00 | Rejected; fixed gate retained |
| Repository B | 34 | 0.875 | 1.000 | 1.00 | Adopted |

Repository B learned one change from the fixed policy: lexical coverage decreased
from `0.60` to `0.50`. Its other selected factors remained a minimum score of `8`,
a required path signal, and at most `8` files.

### External holdout

| Target | Policy | Positive recall | Negative abstention | Safety | Mean reference tokens |
| --- | --- | ---: | ---: | ---: | ---: |
| Repository A | Fixed gated map | 0.20 | 1.00 | 1.00 | 506 |
| Repository A | Calibrated/fallback | 0.20 | 1.00 | 1.00 | 506 |
| Repository B | Fixed gated map | 0.40 | 1.00 | 1.00 | 456 |
| Repository B | Calibrated | **0.80** | 1.00 | 1.00 | 544 |
| Combined | Fixed gated map | 0.30 | 1.00 | 1.00 | 481 |
| Combined | Calibrated/fallback | **0.50** | 1.00 | 1.00 | 525 |

Across successful positive cases, the combined calibrated/fallback policy reduced
reference tokens by a mean `71.93%` against the gold-file reading baseline.

## Findings

| Evidence | Interpretation |
| --- | --- |
| Repository B doubled holdout recall from 0.40 to 0.80. | Repo-local calibration can find a materially better gate. |
| Negative abstention and safety remained 1.00. | The improvement did not come from indiscriminately returning files. |
| Repository A's learned policy was rejected. | Held-out validation prevents a weak local policy from replacing the fallback. |
| A larger earlier context budget did not improve Repository A recall. | Its bottleneck is candidate ranking or map coverage, not gate tuning or token budget. |
| Combined recall remained below 0.80. | Calibration is promising, but not universally sufficient. |

## Current decision

Keep repo-local calibration as an opt-in experimental feature.

- The concept is validated on one of two repositories.
- The reject-and-fallback mechanism behaved correctly on the other repository.
- Automatic adoption should not become the global default until the same experiment
  clears the decision standard across a larger and more varied repository set.
- The next technical experiment should tune candidate-ranking weights and improve
  map coverage; gate-only calibration cannot recover candidates that never rank.

## Caveats

- Two repositories and ten positive holdout cases are not enough for a general
  product claim.
- Git-history changed files are useful weak labels, not guaranteed semantic truth.
- The holdout was manually labeled and can contain judgment error.
- Current calibration tunes gate factors, not lexical, path, and map scoring
  weights.
- The percentages measure retrieval and reference-token volume, not complete
  end-to-end agent task success.
