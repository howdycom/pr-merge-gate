# Security

Report a vulnerability through GitHub private vulnerability reporting on this
repository: Security → Advisories → Report a vulnerability.

Do not open a public issue for a security problem, and do not include tokens,
PATs, or private repository content in the report.

## Design

- The action never checks out or runs code from the pull request. It only
  reads the GitHub API, so it is safe on `pull_request`, `pull_request_review`
  and `schedule` triggers alike.
- It has no runtime dependencies: plain Node 24 and `fetch`. Nothing is
  installed when the action runs.
- The token is read from the `github-token` input and sent only to the
  runner's own `GITHUB_API_URL` / `GITHUB_GRAPHQL_URL`.
- Review comment text is untrusted. The action breaks up `::` and strips control
  characters before logging an excerpt, so a comment cannot inject workflow
  commands.
- Grant the smallest permissions in the README. `statuses: write` is only
  needed when `status-context` is set.
- Pin the action to a full commit SHA or a release tag you trust.
