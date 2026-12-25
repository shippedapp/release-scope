# Changelog

## 1.0.0

First release.

- Lists the Jira tickets that are new in a git tag: step outputs, a JQL query, a Markdown list and a job summary.
- The scope of a tag is every commit not already in an earlier tag of the same family, so a hotfix that
  was released and merged back later is not listed twice.
- Monorepo tags (`api@1.2.3`) and path filters.
- Optional: write the ticket list into the GitHub Release of the tag.
- Runs as a GitHub Action or as a plain script (`node release-scope.mjs`) in any CI.
