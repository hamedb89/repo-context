# Context algebra cache use cases

These use cases describe an experimental cache model for typed repository facts and
rendered context bundles. They do not describe the existing calibration cache.

## What “warm” means

There are two independent kinds of warmth:

1. **Local artifact warmth** means extractors, algebra selections, renderings, or bundles
   are available by fingerprint. It can reduce local work and latency.
2. **Agent-context warmth** means the consuming conversation already contains a particular
   view. It may allow an incremental drilldown, but only when the protocol can verify that
   earlier context is still available.

A locally warm bundle does not by itself reduce model input tokens. If the complete bundle
is sent again, its input size is unchanged.

## Cache layers

```text
source snapshot
  → extracted typed facts
  → algebra view
  → rendered view
  → assembled task bundle
```

Each layer has a narrower cache key:

| Layer     | Key inputs                                                     | Invalidated by                           |
| --------- | -------------------------------------------------------------- | ---------------------------------------- |
| Facts     | source fingerprint, extractor version, evidence fingerprint    | relevant source or extractor changes     |
| View      | fact-graph fingerprint, algebra-program fingerprint            | any selected fact or program change      |
| Rendering | view fingerprint, renderer and version                         | view or renderer changes                 |
| Bundle    | ordered component fingerprints, policy, budget, bundle version | any component or assembly option changes |

Invalidation should follow evidence dependencies. A route-table edit should not invalidate
an unchanged Drizzle ER view, and a schema migration should not invalidate a workspace
dependency view.

## Use case 1 — cold authentication orientation

On the first task for a snapshot, all cache layers miss:

```text
repo map ─┐
manifests ├─→ typed facts → authentication + routes + dependencies → bundle
routes ───┘
```

The large-repository exploratory bundle was 795 reference tokens in native Mermaid. This
number describes serialization only; it does not measure task success or model-token
savings.

## Use case 2 — fact-warm first frontend view

Before the exact follow-up, a fact-warm case is also useful: orientation has already
extracted workspace facts, but no frontend view exists. The view program and renderer run
without re-reading manifests. The large-repository frontend dependency flowchart measured
396 reference tokens.

## Use case 3 — exact bundle-warm follow-up

The unchanged snapshot requests the same authentication bundle. The local system reads the
bundle directly by fingerprint and skips extraction, algebra evaluation, and rendering.

The bundle is still 795 reference tokens if resent. Local cache hits improve preparation
latency, not necessarily model input volume.

## Use case 4 — partially invalidated frontend routes

The route table changes while repository-map and manifest fingerprints remain stable:

```text
dependency view: HIT
route facts/view: MISS
combined bundle: INVALIDATED
```

Only the route extractor and route view rerun. The previous mixed bundle measured 542
reference tokens, but the changed snapshot must be measured again.

## Use case 5 — partially invalidated data schema

A new Drizzle snapshot invalidates foreign-key facts, the ER selection, its rendering, and
dependent bundles. Workspace dependencies remain warm.

The previous ER-plus-dependencies bundle measured 1,368 reference tokens, exceeding a
1,200-token example budget. The expected behavior is to shrink the ER neighborhood or omit
it—not silently truncate relations or endpoints.

## Use case 6 — view-warm contract investigation

Contract evidence and data-dependency views are already rendered, but have not previously
been combined. Facts, views, and renderings hit; bundle assembly misses.

The large-repository compact-mixed bundle measured 661 reference tokens and fits an
800-token budget.

## Use case 7 — agent-context-warm drilldown

The conversation already contains the authentication mindmap and asks for route detail.
Stable view fingerprints can identify the prior view. If the protocol guarantees that it
remains available, the system may send only the route drilldown.

No incremental-token result has been measured. When prior context cannot be verified, the
safe behavior is to send the complete 393-token authentication-plus-routes bundle.

## Machine-readable examples

[`examples/context-algebra-use-cases.example.json`](../examples/context-algebra-use-cases.example.json)
contains the cache states, layer keys, use-case components, expected hit/miss plans, budgets,
and carefully scoped exploratory observations.
