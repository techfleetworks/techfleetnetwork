# Architecture review ledger

Each architectural review (the judge-arch "four questions" pass on a change) is recorded as **one
JSON file per entry** under [`entries/`](./entries/), named:

```
entries/<YYYYMMDDTHHMMSSZ>-<slug>.json
```

one JSON object per file. The UTC stamp makes filename order the entry order, so "the latest review
for a change" stays well defined. Entries are **append-only**: add a new file, never edit or delete
an existing one.

## Why one file per entry (do not bring back `log.jsonl`)

There used to be a single shared append-only file, `log.jsonl`, that every change appended one line
to. Two open PRs both append near the tail, so the moment one merges the other conflicts on the
ledger — the exact class that blocked PR #562. One file per entry makes that impossible by
construction: two PRs add two different paths, which cannot conflict, on any host, with no merge
driver (GitHub ignores `.gitattributes merge=union` when it decides a PR's mergeability — only
distinct paths work). This mirrors how the repo already keeps ADR ids and DB migration versions
collision-free.

`log.jsonl` is **retired and forbidden**: `scripts/ci/check-arch-review-log.mjs`
(`ci-lane: bespoke`) fails CI if `docs/arch-reviews/log.jsonl` reappears or if any entry is
malformed. See [`docs/adr/20261213-arch-review-log-per-file.md`](../adr/20261213-arch-review-log-per-file.md).

The historical entries from the old `log.jsonl` were migrated here byte-faithfully (same JSON
values, one object per file). The `*.md` files in this directory are older human-readable views of
specific entries and are kept as-is for history.

## Adding a review entry

Write `entries/<UTC stamp>-<short-slug>.json` holding one object with at least:
`date`, `ref` (or `change`), `scope`, `files` (array of the files reviewed), `matrix`, `findings`
(array), `verdict`. An optional coverage gate
(`scripts/ci/check-arch-review-coverage.mjs`, advisory) checks that the entry keyed to a change
lists every changed code file.
