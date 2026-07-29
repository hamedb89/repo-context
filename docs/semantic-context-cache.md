# Semantic context cache

The semantic cache turns the repository map and live workspace manifests into a
small typed fact graph. It is a quality scaffold for `context` packs: source
slices remain the primary evidence, while a bounded Mermaid map exposes the
relevant concepts, domains, workspaces, and dependency edges around the task.

Mermaid is never the source of truth. The cached layers are:

1. typed entities and relations, with map or manifest evidence;
2. an algebraic neighborhood program selected from recognized concepts, domains,
   or workspaces;
3. a Mermaid rendering of that selected view.

The cache lives locally at `.repo-context/semantic-context.json` by default and
is not intended for source control. A configured artifact path must be a direct
child of `.repo-context`; this prevents repository configuration from writing
elsewhere. It stores source paths because it is a local evidence cache, but never
stores raw prompts. Cache files are written with owner-only permissions.

## Enable it

```json
{
  "semantic": {
    "enabled": true,
    "maximumTokens": 260,
    "maximumEntities": 14,
    "maximumDepth": 2,
    "maximumViews": 128,
    "maximumMemoryEntries": 256,
    "learning": "passive"
  }
}
```

Or try it once without changing configuration:

```sh
repo-context context "web navigation routes" --semantic --budget 800 --json
```

The renderer progressively narrows the selected graph and then uses compact
Mermaid labels to meet the token budget. When source candidates exist, a map is
included only when at least one readable source slice also fits. If there are no
source candidates, a map-only result is explicitly marked `map-only-advisory`.

## Invalidation and learning

The fact graph is re-established only when its evidence changes: repository
repository map, workspace-producing configuration, workspace-root inventory,
workspace manifests, or configured native-boundary manifests. Ordinary source
edits and unrelated configuration changes keep the cached fact graph and
renderings warm. On invalidation, stale views are rebuilt while still-valid
learning associations are retained.

`learning: "passive"` stores only a hashed normalized-query signature, selected
view fingerprint, usage count, and timestamp for diagnostics. It does not change
fact truth or retrieval ranking. `repo-context feedback record` stores validated
associations only after the caller supplies useful paths from a completed task.
The exported
`recordSemanticFeedback` function is available for integrations that already
have that verified outcome. Those associations apply only to an identical
normalized query signature, preserve prompt token order, and are derived from
the confirmed paths rather than the prior heuristic view.

Clear this cache independently with:

```sh
repo-context cache semantic clean --json
```
