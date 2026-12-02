/**
 * Review-thread check.
 *
 * A review thread is ADDRESSED when either:
 *   - it is resolved (`isResolved`), or
 *   - the PR author posted the most recent non-minimized comment in it
 *     (mode `respond-or-resolve`, the default). "Most recent" is max(createdAt)
 *     among visible comments, not GraphQL node order.
 *
 * Mode `resolve-only` drops the second clause: only `isResolved` clears a
 * thread. Stricter, but it gives the reviewer a veto, so it is opt-in.
 *
 * Only review threads are inspected. PR-level conversation comments have no
 * resolvable state in GitHub, so there is nothing deterministic to gate on.
 *
 * Pull requests whose base branch is in `skipBaseRefs` are not checked (for
 * example release PRs whose commits were already reviewed on their own PRs).
 */

export const DEFAULT_MODE = 'respond-or-resolve'
export const RESOLVE_ONLY_MODE = 'resolve-only'
const MAX_LISTED_THREADS = 10
const THREAD_PAGE_SIZE = 100
const COMMENT_PAGE_SIZE = 100
const MAX_THREAD_PAGES = 20
const MAX_COMMENT_PAGES = 20
const DEFAULT_GRAPHQL_URL = 'https://api.github.com/graphql'
const USER_AGENT = 'pr-merge-gate'

const COMMENT_FIELDS = `
  isMinimized
  body
  url
  createdAt
  author { login }
`

const THREADS_QUERY = `
  query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
    repository(owner: $owner, name: $name) {
      pullRequest(number: $number) {
        isDraft
        baseRefName
        author { login }
        reviewThreads(first: ${THREAD_PAGE_SIZE}, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isResolved
            isOutdated
            path
            line
            comments(first: ${COMMENT_PAGE_SIZE}) {
              pageInfo { hasNextPage endCursor }
              nodes { ${COMMENT_FIELDS} }
            }
          }
        }
      }
    }
  }
`

const COMMENT_PAGE_QUERY = `
  query($id: ID!, $cursor: String) {
    node(id: $id) {
      ... on PullRequestReviewThread {
        comments(first: ${COMMENT_PAGE_SIZE}, after: $cursor) {
          pageInfo { hasNextPage endCursor }
          nodes { ${COMMENT_FIELDS} }
        }
      }
    }
  }
`

/**
 * @typedef {object} ReviewComment
 * @property {{ login?: string } | null} [author]
 * @property {boolean} [isMinimized]
 * @property {string} [body]
 * @property {string} [url]
 * @property {string} [createdAt]
 */

/**
 * @typedef {object} ReviewThread
 * @property {string} [id]
 * @property {boolean} [isResolved]
 * @property {boolean} [isOutdated]
 * @property {string | null} [path]
 * @property {number | null} [line]
 * @property {{ nodes?: ReviewComment[], pageInfo?: { hasNextPage?: boolean, endCursor?: string | null } }} [comments]
 */

/**
 * Pick the latest non-minimized comment by createdAt (not GraphQL node order).
 *
 * @param {ReviewComment[] | null | undefined} comments
 * @returns {ReviewComment | null}
 */
export function latestVisibleComment(comments) {
  const list = Array.isArray(comments) ? comments : []
  const visible = list.filter((comment) => comment?.isMinimized !== true)
  if (visible.length === 0) return null
  return visible.reduce((latest, comment) =>
    commentTimestamp(comment) >= commentTimestamp(latest) ? comment : latest,
  )
}

/**
 * Classify a single review thread.
 *
 * @param {object} input
 * @param {ReviewThread} input.thread
 * @param {string} input.prAuthor
 * @param {string} [input.mode]
 * @param {boolean} [input.ignoreOutdated]
 * @returns {{ addressed: boolean, reason: 'resolved' | 'outdated' | 'author-responded' | 'awaiting-author-response' | 'empty', lastCommentAuthor: string, path: string, line: number | null, url: string, excerpt: string }}
 */
export function evaluateReviewThread({ thread, prAuthor, mode = DEFAULT_MODE, ignoreOutdated = false }) {
  const comments = Array.isArray(thread?.comments?.nodes) ? thread.comments.nodes : []
  const last = latestVisibleComment(comments)
  const lastCommentAuthor = normalizeLogin(last?.author?.login)
  const location = {
    path: typeof thread?.path === 'string' ? thread.path : '(pull request)',
    line: typeof thread?.line === 'number' ? thread.line : null,
    url: typeof last?.url === 'string' ? last.url : '',
    excerpt: excerpt(last?.body),
    lastCommentAuthor,
  }

  if (thread?.isResolved === true) {
    return { addressed: true, reason: 'resolved', ...location }
  }

  // A thread whose every comment is hidden (spam/abuse/off-topic) carries no
  // actionable feedback; treat it as addressed rather than an unclearable block.
  if (!last) {
    return { addressed: true, reason: 'empty', ...location }
  }

  if (ignoreOutdated && thread?.isOutdated === true) {
    return { addressed: true, reason: 'outdated', ...location }
  }

  if (mode !== RESOLVE_ONLY_MODE && lastCommentAuthor && lastCommentAuthor === normalizeLogin(prAuthor)) {
    return { addressed: true, reason: 'author-responded', ...location }
  }

  return { addressed: false, reason: 'awaiting-author-response', ...location }
}

/**
 * Aggregate every review thread on a PR into a gate decision.
 *
 * @param {object} input
 * @param {string} input.prAuthor
 * @param {boolean} [input.isDraft]
 * @param {string} [input.baseRef]
 * @param {ReviewThread[]} input.threads
 * @param {string} [input.mode]
 * @param {boolean} [input.ignoreOutdated]
 * @param {boolean} [input.includeDraft]
 * @param {string[]} [input.skipBaseRefs]
 * @returns {{ status: 'proceed' | 'unresolved' | 'skipped', reason: string, blocking: ReturnType<typeof evaluateReviewThread>[], total: number }}
 */
export function evaluateReviewThreads({
  prAuthor,
  isDraft = false,
  baseRef = '',
  threads,
  mode = DEFAULT_MODE,
  ignoreOutdated = false,
  includeDraft = false,
  skipBaseRefs = [],
}) {
  const list = Array.isArray(threads) ? threads : []

  if (baseRef && skipBaseRefs.includes(baseRef)) {
    return {
      status: 'skipped',
      reason: `Base branch ${baseRef} is in skip-base-refs — review-thread check not enforced.`,
      blocking: [],
      total: list.length,
    }
  }

  if (isDraft && !includeDraft) {
    return {
      status: 'skipped',
      reason: 'Pull request is a draft — review-thread check not enforced.',
      blocking: [],
      total: list.length,
    }
  }

  if (list.length === 0) {
    return {
      status: 'proceed',
      reason: 'No review threads on this pull request.',
      blocking: [],
      total: 0,
    }
  }

  const blocking = list
    .map((thread) => evaluateReviewThread({ thread, prAuthor, mode, ignoreOutdated }))
    .filter((result) => !result.addressed)

  if (blocking.length === 0) {
    return {
      status: 'proceed',
      reason: `All ${list.length} review thread(s) are resolved or answered by the author.`,
      blocking: [],
      total: list.length,
    }
  }

  const expectation =
    mode === RESOLVE_ONLY_MODE
      ? 'Mark each thread resolved.'
      : 'Reply to each thread or mark it resolved.'

  return {
    status: 'unresolved',
    reason: `${blocking.length} of ${list.length} review thread(s) still need the author's attention. ${expectation}`,
    blocking,
    total: list.length,
  }
}

/**
 * @param {string | null | undefined} login
 * @returns {string}
 */
function normalizeLogin(login) {
  if (typeof login !== 'string') return ''
  return login.trim().toLowerCase()
}

/**
 * @param {ReviewComment | null | undefined} comment
 * @returns {number}
 */
function commentTimestamp(comment) {
  if (typeof comment?.createdAt !== 'string' || comment.createdAt.length === 0) {
    return Number.NEGATIVE_INFINITY
  }
  const parsed = Date.parse(comment.createdAt)
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed
}

/**
 * @param {string | null | undefined} body
 * @returns {string}
 */
function excerpt(body) {
  if (typeof body !== 'string') return ''
  const flattened = neutralize(body.replace(/\s+/g, ' ').trim())
  return flattened.length > 120 ? `${flattened.slice(0, 117)}...` : flattened
}

/**
 * @param {object} options
 * @param {string} options.query
 * @param {Record<string, unknown>} options.variables
 * @param {string} options.token
 * @param {(url: string, init: RequestInit) => Promise<Response>} options.fetchImpl
 * @returns {Promise<Record<string, unknown>>}
 */
async function githubGraphql({ query, variables, token, fetchImpl, graphqlUrl = DEFAULT_GRAPHQL_URL }) {
  const response = await fetchImpl(graphqlUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({ query, variables }),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`GitHub GraphQL HTTP ${response.status}: ${text.slice(0, 500)}`)
  }

  const body = await response.json()
  if (body.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(body.errors).slice(0, 500)}`)
  }
  return body
}

/**
 * Follow a thread's comment connection until it is exhausted.
 *
 * @param {ReviewThread} thread
 * @param {object} options
 * @param {string} options.token
 * @param {(url: string, init: RequestInit) => Promise<Response>} options.fetchImpl
 * @param {number} options.maxCommentPages
 * @returns {Promise<ReviewThread>}
 */
async function completeThreadComments(thread, { token, fetchImpl, graphqlUrl, maxCommentPages }) {
  const comments = thread?.comments
  /** @type {ReviewComment[]} */
  const nodes = Array.isArray(comments?.nodes) ? [...comments.nodes] : []
  let hasNextPage = comments?.pageInfo?.hasNextPage === true
  let cursor = comments?.pageInfo?.endCursor ?? null
  let pages = 1

  while (hasNextPage) {
    if (!cursor) {
      break
    }
    if (!thread?.id) {
      throw new Error('Review thread is missing an id; cannot paginate comments.')
    }
    if (pages >= maxCommentPages) {
      throw new Error(
        `Review-comment pagination exceeded ${maxCommentPages} pages on a thread; refusing to fail-open.`,
      )
    }

    const body = await githubGraphql({
      query: COMMENT_PAGE_QUERY,
      variables: { id: thread.id, cursor },
      token,
      fetchImpl,
      graphqlUrl,
    })
    const connection = body?.data?.node?.comments
    if (Array.isArray(connection?.nodes)) {
      nodes.push(...connection.nodes)
    }
    hasNextPage = connection?.pageInfo?.hasNextPage === true
    cursor = connection?.pageInfo?.endCursor ?? null
    pages += 1
  }

  return { ...thread, comments: { nodes } }
}

/**
 * Fetch every review thread on a PR, following pagination.
 *
 * Throws (CLI exit 2) when a page cap is hit with more pages remaining so the
 * gate cannot emit proceed over a truncated thread list.
 *
 * @param {object} options
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number} options.prNumber
 * @param {string} options.token
 * @param {(url: string, init: RequestInit) => Promise<Response>} [options.fetchImpl]
 * @param {string} [options.graphqlUrl]
 * @param {number} [options.maxThreadPages]
 * @param {number} [options.maxCommentPages]
 * @returns {Promise<{ prAuthor: string, isDraft: boolean, baseRef: string, threads: ReviewThread[] }>}
 */
export async function fetchReviewThreads({
  owner,
  repo,
  prNumber,
  token,
  fetchImpl = globalThis.fetch,
  graphqlUrl = DEFAULT_GRAPHQL_URL,
  maxThreadPages = MAX_THREAD_PAGES,
  maxCommentPages = MAX_COMMENT_PAGES,
}) {
  if (!owner || !repo || !prNumber || !token) {
    throw new Error('owner, repo, prNumber, and token are required')
  }

  /** @type {ReviewThread[]} */
  const threads = []
  let cursor = null
  let prAuthor = ''
  let isDraft = false
  let baseRef = ''

  for (let page = 0; page < maxThreadPages; page++) {
    const body = await githubGraphql({
      query: THREADS_QUERY,
      variables: { owner, name: repo, number: prNumber, cursor },
      token,
      fetchImpl,
      graphqlUrl,
    })

    const pr = body?.data?.repository?.pullRequest
    if (!pr) {
      throw new Error(`Pull request #${prNumber} not found in ${owner}/${repo}`)
    }

    prAuthor = pr.author?.login ?? ''
    isDraft = pr.isDraft === true
    baseRef = typeof pr.baseRefName === 'string' ? pr.baseRefName : ''

    const threadConnection = pr.reviewThreads
    if (Array.isArray(threadConnection?.nodes)) {
      threads.push(...threadConnection.nodes)
    }

    const hasMore = threadConnection?.pageInfo?.hasNextPage === true && threadConnection.pageInfo.endCursor
    if (!hasMore) {
      break
    }
    if (page === maxThreadPages - 1) {
      throw new Error(
        `Review-thread pagination exceeded ${maxThreadPages} pages (${maxThreadPages * THREAD_PAGE_SIZE} threads); refusing to fail-open.`,
      )
    }
    cursor = threadConnection.pageInfo.endCursor
  }

  const completed = []
  for (const thread of threads) {
    completed.push(await completeThreadComments(thread, { token, fetchImpl, graphqlUrl, maxCommentPages }))
  }

  return { prAuthor, isDraft, baseRef, threads: completed }
}

/**
 * Comment text and logins are attacker-controlled (anyone who can comment on a
 * public repository). Break up `::` so a log line can never be parsed as a
 * workflow command, and drop control characters.
 *
 * @param {string} text
 * @returns {string}
 */
export function neutralize(text) {
  // eslint-disable-next-line no-control-regex
  return String(text).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/::/g, ': :')
}
