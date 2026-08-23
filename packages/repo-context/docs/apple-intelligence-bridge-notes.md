# Apple Intelligence bridge — exploratory notes

## Status

This is a working note for independent review. It is not product evidence and does
not justify integrating an Apple Intelligence bridge.

The experiments were exploratory, used a disposable harness in `/tmp`, and did not
persist privacy-safe result artifacts. Treat all counts below as debugging signals
that should be reproduced with a frozen protocol before they are cited.

## Question

Can a small on-device Apple model reduce cloud-model token use by handling narrow
repository-context tasks such as:

- classifying simple versus complex requests;
- reranking deterministic retrieval candidates;
- compacting source evidence; or
- selecting exact source lines?

The intended boundary is that deterministic repository safety and abstention remain
authoritative. A local model must fail closed and must not replace original source
evidence sent to the final reasoning model.

## Environment observed

- Apple Foundation Models availability reported `available`.
- Host was Apple Silicon (`arm64`) on macOS 26.5.2.
- The observed local context ceiling was approximately 4,096 tokens.
- The exact on-device model build was not recorded.
- The disposable timing helper discarded sub-second precision, so per-call timing
  values from the harness are not reliable performance measurements.

Any repeat should record OS, hardware, framework/model identity when available,
prompt hash, source snapshot fingerprint, timestamp, cold/warm state, timeout
policy, and fallback count.

## What was tried

| Experiment                    | Exploratory observation                                                                                                                                                                              | Correct interpretation                                                                                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Simple/complex classification | First prompt scored 4/8 by exact output; stricter routing scored 5/8.                                                                                                                                | Labels were subjective, format and routing errors were mixed, and some complex tasks were confidently labeled simple. Unsafe on this fixture.                                               |
| Free-form compaction          | Roughly 56–84% character reduction on three excerpts.                                                                                                                                                | Important identifiers and control-flow facts were omitted or distorted. Character reduction is not token reduction, and substring retention is not factual correctness.                     |
| Exact-line selection          | Roughly 88–93% character reduction with 25–57% recall of hand-selected critical lines.                                                                                                               | The selected evidence omitted decisive conditions. The gold lines were subjective and brittle. Unsafe as sole downstream evidence.                                                          |
| Description-based reranking   | Semantically correct on the initial 6 cases and a harder 8-case set; the harder set repeated consistently.                                                                                           | Queries closely paraphrased hand-written candidate descriptions. This measured obvious description matching, not realistic repository reranking.                                            |
| Anonymized source reranking   | A medium-window batch was rejected near the local context ceiling. With smaller windows, 1/8 responses produced one valid candidate ID; a simple lexical baseline selected the expected excerpt 8/8. | This falsified the strong interpretation of the description result. The source fixture and queries were still hand-authored, so neither 1/8 nor 8/8 is an independent performance estimate. |

The smaller anonymized-source run took about 134 seconds for eight decisions. In
seven cases the model mostly echoed multiple candidate blocks instead of returning
one ID, so strict fail-closed parsing correctly fell back. Guided/structured
generation was not tested and may improve output validity, but it would not by
itself demonstrate ranking improvement.

## How the misleading result arose

The initial reranking result looked strong because:

1. Candidate descriptions explicitly stated each file's responsibility.
2. Queries repeated distinctive phrases from those descriptions.
3. The same small group of files was used to author and evaluate the cases.
4. There was initially no lexical or deterministic comparison arm.
5. Output normalization fixed path formatting, which made the interface look more
   robust without testing retrieval quality.
6. Repetition showed stability only on the same answer-leaking fixture.

The corrected conclusion is narrow:

- the tested classifier and evidence compressors are not safe;
- description matching was repeatable but not meaningful evidence;
- realistic local reranking remains unproven;
- the naive full-batch source prompt was too large, slow, and format-unreliable.

No experiment measured end-to-end task success, actual ChatGPT billing tokens,
re-query frequency, or total user-visible latency.

## Where reranking could affect this repository

Deterministic retrieval already discovers, scores, gates, and caps candidates in
`src/task-retrieval.js`. A reranker placed after that gate cannot recover a file
that is absent from the selected candidate set.

Candidate ordering can still affect the final pack because `src/context-pack.js`
processes candidates sequentially and stops when adding the next candidate would
exceed the reference-token budget. A post-gate reranker can therefore change:

- which selected candidates fit in the pack;
- packed gold-path recall;
- the number of packed files and reference tokens; and
- which already-selected safety decoys are exposed.

Before testing a reranker, calculate its available headroom:

```text
reranking headroom = selected-candidate recall - packed recall
```

If this gap is near zero, a post-gate reranker has little opportunity to help.
Changing pre-gate ranking or discovery would be a separate, higher-risk experiment.

## Strategies still worth falsifying

### 1. Local micro-batch tournament

Instead of placing eight source excerpts in one prompt:

1. Deterministically retrieve a fixed top set.
2. Divide it into groups of two or three.
3. Select one or two candidates from each group.
4. Rank the finalists in one last small call.
5. Repeat with seeded candidate rotations to measure bracket and position effects.

Use guided/structured generation and require supplied opaque IDs. An invalid,
duplicate, missing, timed-out, or invented ID must fall back to deterministic
ordering.

Micro-batching reduces per-call context but introduces more calls, more latency,
and tournament inconsistency. It should be compared with the deterministic order,
not evaluated only against hand-written gold answers.

### 2. Pointwise local scoring

Give the model one query and one small candidate card per call, then combine the
scores deterministically. This avoids a large listwise prompt and may allow limited
parallelism.

Risks include poorly calibrated scores across independent sessions, every candidate
being marked relevant, and local inference serialization. Measure repeat variance
and do not assume that pointwise confidence values are comparable.

### 3. Deterministic candidate cards

Candidate context should not contain hand-authored semantic descriptions. A
production-shaped card could contain:

- opaque candidate ID;
- path;
- existing deterministic score;
- matched terms and retrieval signals;
- exported symbol names; and
- a very small exact source window.

Every model arm and baseline arm must receive the same frozen candidate set and
metadata. Paths may be included if they are available in production, but the
deterministic baseline must receive the same path evidence.

### 4. Cached repository bootstrap

A separate possibility is one high-quality cloud call that produces a persistent,
evidence-linked repository guide for many later tasks. Cache cards by Git blob or
source fingerprint so only changed files are invalidated.

This is different from conversationally priming a local session:

- A preliminary chat turn consumes the same small context window and may make the
  local call worse.
- A local summarization turn inherits the evidence-loss problem already observed.
- A persistent bootstrap can amortize an initial cloud cost across many tasks.

The bootstrap becomes worthwhile only after enough later calls:

```text
approximate break-even task count
  = bootstrap cloud tokens / cloud tokens saved per later task
```

The cache must preserve links to exact source, record its source fingerprint, and
never become the sole evidence for the final answer.

### 5. A dedicated non-generative local ranker

Local embeddings, BM25-style scoring, or a small dedicated cross-encoder may fit
this job better than a general-purpose generative model. Deterministic retrieval
already consumes zero cloud tokens; a local generative bridge is useful only if it
improves packed recall or prevents expensive cloud re-fetches.

## Proposed controlled evaluation

Use a new private held-out suite outside this repository. Freeze prompts and tuning
before evaluating it.

For every case:

1. Run deterministic gated retrieval once.
2. Freeze the selected candidate set and source snapshot.
3. Compare these ordering arms:
   - existing deterministic order;
   - Apple-local order;
   - seeded random-order placebo;
   - gold-first oracle order as an upper-bound diagnostic only.
4. Pack each arm with identical budgets, windows, and source.
5. Repeat local inference to measure stability and cold/warm latency.

Recommended budgets are 400, 800, and 1,200 reference tokens, matching the existing
retrieval experiments.

Primary metrics:

- selected recall and packed recall;
- recall at ranks 1, 3, and 5;
- reciprocal rank of the first gold path;
- paired gold-rank wins and losses versus deterministic order;
- parse-validity, fallback, timeout, and repeat-instability rates;
- negative gate abstention recorded separately from an empty pack;
- forbidden-path hits;
- serialized reference tokens; and
- p50 and p95 local latency.

Later, if repository-level metrics improve, run an end-to-end task evaluation that
measures final-answer quality, cloud input/output tokens, re-fetches, and total
latency.

## Required controls and safety checks

- Discovery recall, selected recall, candidate-set identity, and zero-candidate gate
  abstention must be identical across ordering arms.
- Safety cases need realistic forbidden decoys in the selected candidate set;
  otherwise reranking safety is tested vacuously.
- Treat the oracle whole-file comparison only as a gold-file context baseline, not
  measured cloud-token savings.
- Do not persist raw private queries, paths, prompts, source, or model responses.
- Persist aggregate metrics, suite hash, snapshot fingerprints, effective options,
  timestamp, environment identity, prompt hash, timeout policy, and fallback count.
- Keep original source excerpts available to the final reasoning model.
- Fail closed to deterministic ordering on every local-model error.

## Questions for independent reviewers

1. Is there measurable selected-to-packed recall headroom for reranking?
2. Does the proposed insertion point change only order, or can it accidentally
   change gating, candidate identity, or safety behavior?
3. Are candidate cards fully deterministic and free of gold-label leakage?
4. Is a strict permutation required, or is top-k selection enough for the packer?
5. Can guided generation guarantee the output contract within the local context
   budget?
6. Do micro-batch and pointwise approaches outperform the existing deterministic
   order after including local latency and fallback?
7. Does candidate rotation expose position or tournament bias?
8. Are the held-out cases independent of repository maps, Git-history calibration,
   prompt development, and prior model outputs?
9. Is the private artifact policy sufficient to prevent source or path leakage?
10. Is any claimed token reduction measured end to end rather than inferred from
    characters or an oracle whole-file baseline?

## Current recommendation

Do not integrate a local bridge yet.

The next cheapest decision is to measure selected-to-packed recall headroom using
the existing deterministic pipeline. If headroom exists, test strict structured
micro-batches and pointwise scoring against deterministic, random, and oracle
ordering on a frozen development suite. Only a later untouched holdout should be
used to decide whether the bridge is worthwhile.
