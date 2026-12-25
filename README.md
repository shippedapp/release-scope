# release-scope

List the Jira tickets that are new in a git tag.

On a tag push it finds the commits that were not in any earlier release, reads the Jira issue keys from
their messages, and gives you the keys, a JQL query, a Markdown list and a job summary.

- **No Jira credentials.** It reads git history and nothing else. It makes no network calls, unless you ask it
  to write the list into the GitHub Release.
- **Nothing listed twice.** A hotfix that was released on its own and merged back later is not reported
  again in the next release ([how](#how-the-range-is-found)).
- **Monorepos.** Per-component tags (`api@1.2.3`) and path filters.
- **Any CI.** A GitHub Action, and a plain script for everything else.

To try it without installing anything, paste a `git log` into
[shipped-app.dev/jira-keys-from-git-log.html](https://shipped-app.dev/jira-keys-from-git-log.html).
It runs in your browser.

## GitHub Actions

```yaml
on:
  push:
    tags: ['v*']

jobs:
  scope:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0   # the full history, so earlier tags are there
      - uses: shippedapp/release-scope@v1
        id: scope
        with:
          jira-base-url: https://acme.atlassian.net   # optional, turns keys into links
      - run: echo "Tickets in this release: ${{ steps.scope.outputs.keys }}"
```

The job summary shows a table of tickets, the JQL, and the commits that mention no ticket.

### Inputs

All are optional.

| Input | Default | What it does |
|---|---|---|
| `tag` | the pushed tag | Tag to describe. |
| `previous-tag` | from history | Compare with this tag instead: a plain two-tag range. |
| `tag-glob` | from the tag | Which tags belong together: `v*`, `api@*`. `v1.5.0` gives `v*`, `api@1.2.3` gives `api@*`. |
| `paths` | | Only commits touching these paths (space separated). |
| `skip-prerelease-base` | `false` | Ignore pre-release tags (`v1.5.0-rc1`) when looking for earlier tags, so a final release lists everything since the last final release. |
| `projects` | | Only these Jira projects, e.g. `ABC WEB`. |
| `ignore-projects` | a built-in list | Projects to leave out. See [False positives](#false-positives). |
| `case-insensitive` | `false` | Also match lower-case keys such as `abc-123`. |
| `jira-base-url` | | Your Jira address. Used only to build links. |
| `update-release` | `false` | Write the ticket list into the GitHub Release of the tag. |
| `github-token` | `github.token` | Used only by `update-release`. |
| `mention-shipped` | `true` | One line about Shipped at the end of the job summary. It is never written anywhere else. |
| `max-commits` | `5000` | Stop after this many commits. |

### Outputs

| Output | Example |
|---|---|
| `tag`, `previous-tag` | `v1.5.0`, `v1.4.2` |
| `keys` | `ABC-12 ABC-15 WEB-3` |
| `keys-csv` | `ABC-12,ABC-15,WEB-3` |
| `count` | `3` |
| `jql` | `key in (ABC-12, ABC-15, WEB-3)` |
| `jql-url` | a link that opens the JQL in Jira (needs `jira-base-url`) |
| `markdown` | `- [ABC-12](https://acme.atlassian.net/browse/ABC-12): Fix rounding` and so on |
| `commit-count`, `unlinked-count` | `14`, `2` (commits with no ticket) |
| `reverted-keys` | keys that appear in a revert commit |

### Put the tickets in the GitHub Release

```yaml
jobs:
  scope:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
      - uses: shippedapp/release-scope@v1
        with:
          jira-base-url: https://acme.atlassian.net
          update-release: true
```

Run it after the release exists (drafts are found too). The list goes between two HTML comments, so a later
run replaces it and leaves the rest of your release notes alone. If there is no release yet, or the token may
not write, the step says so and does not fail.

### Monorepo

```yaml
on:
  push:
    tags: ['api@*']
# ...
      - uses: shippedapp/release-scope@v1
        with:
          paths: services/api libs/shared
```

`api@1.3.0` is compared with earlier `api@*` tags only, and only commits touching those paths count.

## Any other CI, or your laptop

The script needs git and Node 20 or later.

```bash
curl -fsSLO https://raw.githubusercontent.com/shippedapp/release-scope/v1.0.0/release-scope.mjs
curl -fsSLO https://raw.githubusercontent.com/shippedapp/release-scope/v1.0.0/scope-core.mjs
node release-scope.mjs --tag v1.5.0
```

```
tag v1.5.0, previous tag v1.4.2, 14 commit(s)

3 Jira ticket(s):
  ABC-12
  ABC-15
  WEB-3

JQL: key in (ABC-12, ABC-15, WEB-3)

2 commit(s) with no ticket:
  3f2a1b9 Fix typo in README
  9c8d7e6 Bump lodash
```

`--format json`, `markdown`, `keys` or `jql` print just that. Every input above is also a flag
(`--tag-glob 'api@*'`, `--paths "services/api"`). On GitLab CI and Bitbucket Pipelines the tag being built is
picked up by itself; clone the full history (`GIT_DEPTH: 0`, or `clone: depth: full`).

## How the range is found

The scope of a tag is every commit reachable from it that is not reachable from an earlier tag of the same
family (the same `tag-glob`).

```
v1.0.0 ── A ── B ── v1.1.0 ── M ── E ── v1.2.0
   \                         /
    C ───── v1.0.1 ─────────
```

- `v1.0.1` contains only `C`, although it was tagged after `v1.1.0`.
- `v1.2.0` contains only `M` and `E`. The plain range `v1.1.0..v1.2.0` also lists `C`, which already shipped
  in `v1.0.1`.

`previous-tag` in the outputs is the nearest of those earlier tags. To compare two tags of your own choice,
set the `previous-tag` input.

## False positives

Anything shaped like `ABC-123` in a commit subject or body is a candidate, including a branch name in a merge
commit. Without Jira credentials nothing can check that the project exists, so words that are followed by a
number in ordinary commit messages are left out by default: `UTF-8`, `SHA-256`, `ISO-8601`, `CVE-2026-1234`,
`GH-12` and [about forty more](scope-core.mjs). The job summary names what was left out.

- Your project is on that list (say `ES` or `MD`): set `ignore-projects: none`, or list your own.
- You want certainty: set `projects: ABC WEB` and only those count.

A wrong key shows up in Jira as a warning above the search results, or as somebody else's ticket if a
project with that key happens to exist, so a clean list matters.

## What it does not do

It does not talk to Jira: no ticket titles, statuses or Fix Versions, and nothing is written to Jira. If you
want the release inside Jira, across components, with QA sign-off and a report of what drifted from the
plan, that is what [Shipped](https://shipped-app.dev/) does, from the same tags.

## Licence

MIT
