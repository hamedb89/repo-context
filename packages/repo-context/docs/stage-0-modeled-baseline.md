# Stage 0 build ticket — `targeted-rg-v1` modeled baseline

## Objective

Add a second, explicitly modeled token baseline for `context` receipts. It represents a
fixed manual workflow: two raw repository searches followed by reading up to three complete
files. It is a comparison model, not observed agent behaviour and not a product claim.

## Scope

Change `src/usage.js`, its type declarations, focused tests, and the README wording for
`--measure-savings` / `--record-usage`. Do not change retrieval, ranking, packing,
calibration, or the existing `configured-search-roots-v1` calculation.

## Exact model

The model is available only for a successful `context` receipt with a non-empty string at
`receipt.data.subject`. For every other command, return an unavailable `targeted-rg-v1`
baseline with a reason; do not invent a query.

For an available query, use the same configured usage search profile and ignored-path rules
as `configured-search-roots-v1`.

1. Normalize the query into distinct lower-case word tokens matching
   `[a-z0-9][a-z0-9_-]*`, preserving first appearance. If no tokens remain, mark the model
   unavailable.
2. Run exactly two `rg` searches within that profile:
   - `literal-phrase`: `-n -i --no-heading --color never --max-count 20 --fixed-strings`
     followed by `--` and the complete query;
   - `any-query-token`: the same output flags and `--max-count 20`, followed by `--` and
     one escaped regular expression matching any normalized token.
     `--max-count 20` is per file, per search. Do not inherit the retrieval implementation's
     `--max-count 3`, and do not omit the `--` separator before either pattern.
3. Retain only regular, readable files and count matching lines per path. Merge the two
   searches **by path before ranking**: a literal-phrase matching line contributes four
   points and an any-token matching line contributes one. Sort the merged paths by
   descending weighted score, then ascending path.
4. Read the first three unique paths in that deterministic order as complete files. Fewer
   matching files is valid; zero matching files is still an available model with zero
   whole-file reads.
5. Count reference tokens from the full, ephemeral search transcripts that the modeled
   agent receives: each search's query/arguments and complete raw `rg` stdout (paths, line
   numbers, and matching text). Add the selected complete-file tokens;
   `referenceWorkflowTokens` is their sum. Count before redaction, then discard the raw
   transcript. Persist only the query shape, aggregate match counts, and selected-file
   count; never persist raw query text, paths, source, or search output.

The model parameters are fixed for version 1: two searches, literal weight 4, and three
whole-file reads. A future change requires a new baseline name, such as
`targeted-rg-v2`; it must not silently alter v1.

## Result shape

`measureRepositorySavings` should return a versioned container with both baselines:

```json
{
  "schemaVersion": 2,
  "baselines": {
    "configured-search-roots-v1": {
      "kind": "whole-search-roots",
      "available": true
    },
    "targeted-rg-v1": {
      "kind": "modeled",
      "available": true,
      "assumptions": {
        "searches": ["literal-phrase", "any-query-token"],
        "literalMatchWeight": 4,
        "wholeFileReads": 3
      },
      "referenceSearchTokens": 0,
      "referenceWholeFileTokens": 0,
      "referenceWorkflowTokens": 0,
      "referenceTokensSaved": 0
    }
  }
}
```

Use the existing receipt's reference-token count as the comparator. Keep the legacy
baseline's fields intact inside the new container. Do not rewrite old JSONL records.

## Failure meaning

The receipt must use at least **20% fewer** reference tokens than the modeled workflow:
`referenceTokensSaved / referenceWorkflowTokens >= 0.20`. If it does not, withdraw the
token-savings claim for this model. Record the result without changing query selection,
file count, weights, or threshold. The correct next step is to collect observed
agent-session data or reassess the token-savings premise, not tune this model until it
looks favourable. This gate does not invalidate other possible product value, such as
retrieval quality, abstention, or privacy.

## Acceptance tests

- A deterministic fixture proves both baseline objects and their reference-token totals.
- The modeled baseline uses exactly two searches and no more than three complete files.
- Both searches use `--max-count 20` and a `--` pattern separator; a subject beginning
  with `-` is treated as text, not an option.
- Full ephemeral search transcripts affect token totals, while their raw text and paths do
  not appear in serialized usage records.
- Results from both searches are merged per path before weighted ranking.
- Reordering `rg` output cannot change selected paths or totals.
- A non-`context` receipt and a query with no usable tokens return a modeled unavailable
  result with a reason.
- An empty search result is available and reports zero whole-file reads.
- Serialized usage records contain no raw query, path, source, or search output from the
  modeled baseline.
- The old `configured-search-roots-v1` fields retain their current values for the same
  fixture.

Run `bun test` and `bun run check` before handoff.

Passing those checks verifies the implementation and regression suite; it does not verify
the modeled token-savings claim. That claim requires a recorded Stage 0 run.
