# PR merge gate

A GitHub Action that keeps a pull request from merging while:

- it has **merge conflicts** with its base branch, or
- it has **review threads the author has not answered or resolved**.

It only reads the GitHub API. It never checks out or runs code from the pull
request, and it has no dependencies to install.

## Quick start

Copy both files from [`examples/`](examples/) into `.github/workflows/`:

- [`pr-merge-gate.yml`](examples/pr-merge-gate.yml) runs the gate and posts a
  `pr-merge-gate` commit status.
- [`pr-merge-gate-review-events.yml`](examples/pr-merge-gate-review-events.yml)
  is a permissionless relay for review events.

Then make the **`pr-merge-gate`** commit status a required check in branch
protection (or a ruleset). Use the status, not a job name: the status always
lands on the pull request's head commit.

### Why two files

The gate writes commit statuses, so it must never run a workflow file the pull
request can edit. `pull_request`, `pull_request_review` and
`pull_request_review_comment` all run the pull request's own copy of the
workflow, so a branch could swap the action for a step that marks itself green.
The example therefore only uses triggers that run the **default branch's**
workflow:

| Trigger               | Why                                                                 |
| --------------------- | ------------------------------------------------------------------- |
| `pull_request_target` | opened, pushed, reopened, ready, back to draft, base branch changed |
| `workflow_run`        | woken by the relay when a review or review comment lands            |
| `merge_group`         | reports the status on merge queue commits                           |
| `schedule`            | thread resolves fire no event; also covers fork pull requests       |

The relay runs the pull request's copy, but it has `permissions: {}` and does
nothing except finish. Neither file checks out pull request code, so
`pull_request_target` is safe here.

The new files take effect once they are on the default branch.

## How a review thread is cleared

| Mode (`review-threads-mode`)   | Cleared when                                                     |
| ------------------------------ | ---------------------------------------------------------------- |
| `respond-or-resolve` (default) | the thread is resolved, **or** the PR author wrote the last reply |
| `resolve-only`                 | the thread is resolved                                           |

Threads whose comments are all hidden count as cleared. Draft pull requests
are skipped entirely (conflicts and threads) unless `include-draft: true`. Only review threads count:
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
| `include-draft`       | `false`               | Check drafts too (conflicts and review threads).                                                |
| `skip-base-refs`      | (empty)               | Comma- or newline-separated base branches whose pull requests skip the review-thread check.     |
| `status-context`      | (empty)               | Post a commit status on the head commit. Skip an unchanged state and description. Needs `statuses: write`. |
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

### Pull requests that share a head commit

A commit status belongs to a commit, not to a pull request. When two open pull
requests have the same head commit (say one into `main`, one into `develop`),
the gate evaluates both and publishes the most severe verdict, so one cannot
turn the other's required check green.

### Merge queues

On `merge_group` the action posts success on the queue commit: every pull
request in the group already passed the gate to enter the queue.

### Unchanged statuses

The sweep runs every 15 minutes. GitHub allows 1000 statuses per commit SHA
and context, and creating another one fails. Before it posts, the action
reads the combined status and skips the write when that context already has
the same state and description. A changed verdict is still posted. The link
on an unchanged status keeps pointing at the run that first published it.

## Security

See [SECURITY.md](SECURITY.md).

## Development

```sh
npm test   # Node 24+, no install needed
```

## License

MIT
