# PR merge gate

A GitHub Action that keeps a pull request from merging while:

- it has **merge conflicts** with its base branch, or
- it has **review threads the author has not answered or resolved**.

It only reads the GitHub API. It never checks out or runs code from the pull
request, and it has no dependencies to install.

## Quick start

Add `.github/workflows/pr-merge-gate.yml`:

```yaml
name: PR merge gate

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]
  pull_request_review:
    types: [submitted, dismissed]
  pull_request_review_comment:
    types: [created, edited, deleted]
  schedule:
    # Resolving a review thread fires no Actions event. The sweep re-checks
    # every open pull request so the status turns green without a new push.
    - cron: '*/15 * * * *'

permissions:
  contents: read

concurrency:
  group: pr-merge-gate-${{ github.event.pull_request.number || 'sweep' }}
  cancel-in-progress: true

jobs:
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      pull-requests: read
      statuses: write
    steps:
      - uses: howdycom/pr-merge-gate@v1
        with:
          mode: ${{ github.event_name == 'schedule' && 'sweep' || 'check' }}
          status-context: pr-merge-gate
```

Then make the **`pr-merge-gate`** commit status a required check in branch
protection (or a ruleset). Use the status, not the job name: review events run
the job on a different check suite, but the status always lands on the pull
request's head commit.

## How a review thread is cleared

| Mode (`review-threads-mode`)   | Cleared when                                                     |
| ------------------------------ | ---------------------------------------------------------------- |
| `respond-or-resolve` (default) | the thread is resolved, **or** the PR author wrote the last reply |
| `resolve-only`                 | the thread is resolved                                           |

Threads whose comments are all hidden count as cleared. Draft pull requests
are not checked unless `include-draft: true`. Only review threads count:
ordinary conversation comments cannot be resolved, so they are not gated.

## Inputs

| Input                 | Default               | Description                                                                                     |
| --------------------- | --------------------- | ----------------------------------------------------------------------------------------------- |
| `github-token`        | `${{ github.token }}` | Token for the API calls.                                                                        |
| `mode`                | `check`               | `check` one pull request, or `sweep` every open one (needs `status-context`).                   |
| `pr-number`           | from the event        | Pull request to check.                                                                          |
| `check-conflicts`     | `true`                | Fail on merge conflicts.                                                                        |
| `fail-on-unknown`     | `false`               | Fail when GitHub still has not computed mergeability after `max-attempts`.                      |
| `review-threads`      | `enforce`             | `enforce`, `warn` (annotate only) or `off`.                                                     |
| `review-threads-mode` | `respond-or-resolve`  | See the table above.                                                                            |
| `ignore-outdated`     | `false`               | Treat threads on outdated diffs as cleared.                                                     |
| `include-draft`       | `false`               | Check review threads on drafts too.                                                             |
| `skip-base-refs`      | (empty)               | Comma- or newline-separated base branches whose pull requests skip the review-thread check.     |
| `status-context`      | (empty)               | Also post a commit status with this name on the head commit. Needs `statuses: write`.           |
| `fail-job`            | `true`                | In `check` mode, fail the step when the pull request is blocked.                                |
| `max-attempts`        | `15`                  | Mergeability polls while GitHub computes it.                                                    |
| `delay-seconds`       | `2`                   | Seconds between polls.                                                                          |

## Outputs

| Output           | Values                                                                |
| ---------------- | --------------------------------------------------------------------- |
| `result`         | `proceed`, `conflict`, `unresolved-comments`, `unknown`, `skipped`, `error` |
| `mergeable`      | `proceed`, `conflict`, `unknown`, `skipped`, `error`                  |
| `review-threads` | `proceed`, `unresolved`, `warn`, `skipped`, `error`                   |

Use the outputs to stop expensive CI early:

```yaml
jobs:
  gate:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: read
    outputs:
      result: ${{ steps.gate.outputs.result }}
    steps:
      - id: gate
        uses: howdycom/pr-merge-gate@v1
  build:
    needs: gate
    # ...
```

## Permissions

| Permission            | When                       |
| --------------------- | -------------------------- |
| `pull-requests: read` | always                     |
| `statuses: write`     | when `status-context` is set |

Pull requests from forks get a read-only token, so posting a status fails on
them. The scheduled sweep runs with a write token and posts it for them.
Dependabot runs also get a read-only token; the sweep covers those too.

## Security

See [SECURITY.md](SECURITY.md).

## Development

```sh
npm test   # Node 24+, no install needed
```

## License

MIT
