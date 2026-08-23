---
name: repo-context
description: Use for repository-specific discovery, impact analysis, and verification planning in a repository configured with repo-context, and before continuing broad or long-running Codex tasks that may need a checkpoint.
---

# Repository Context

Before a bare continuation, scope change, or another broad implementation
slice, run:

```sh
repo-context codex guard --current --mcp
```

Run the guard at most once per turn. Continue normally for `ok`. For `warning`,
finish only the current bounded slice and produce a compact handoff. For
`critical`, do not start another broad slice; produce a handoff and fresh-task
prompt unless the user explicitly says to continue anyway.

At the start of repository-scoped work, run:

```sh
repo-context agent instructions --json
```

Follow the returned workflow rather than loading the complete repository map or running broad searches. In particular:

- Use `where` for a known product concept.
- Use `search` only for an unknown term or source evidence.
- Use `inspect file` for a specific repository file.
- Use `impact` and then `test affected` before choosing verification for a change.

Treat the returned source commit and dirty fingerprint as the scope of its evidence. Re-run a focused command after relevant repository changes.
