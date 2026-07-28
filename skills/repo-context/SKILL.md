---
name: repo-context
description: Use this skill for repository-specific discovery, impact analysis, and verification planning in a repository configured with repo-context.
---

# Repository Context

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
