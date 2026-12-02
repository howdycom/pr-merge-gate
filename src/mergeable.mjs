/**
 * Merge-conflict check.
 *
 * GitHub reports mergeability asynchronously. Until computation finishes,
 * `mergeable` is UNKNOWN (GraphQL) / null (REST). This module:
 *   - fails closed only on definitive CONFLICTING / DIRTY
 *   - treats UNKNOWN as "retry"
 *   - treats MERGEABLE as proceed (even when mergeStateStatus is BLOCKED for
 *     other reasons like required reviews — those are not merge conflicts)
 *
 * Transport: GitHub GraphQL (`pullRequest.mergeable` / `mergeStateStatus`).
 */

export const DEFAULT_GRAPHQL_URL = 'https://api.github.com/graphql'
const USER_AGENT = 'pr-merge-gate'

/** @typedef {'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null | undefined | string} MergeableValue */
/** @typedef {'CLEAN' | 'DIRTY' | 'UNSTABLE' | 'BLOCKED' | 'BEHIND' | 'HAS_HOOKS' | 'UNKNOWN' | 'DRAFT' | null | undefined | string} MergeStateStatus */

/**
 * @param {object} input
 * @param {MergeableValue} input.mergeable GraphQL mergeable or REST boolean/null
 * @param {MergeStateStatus} [input.mergeStateStatus] GraphQL mergeStateStatus or REST mergeable_state
 * @returns {{ status: 'proceed' | 'conflict' | 'unknown', reason: string }}
 */
export function evaluateMergeability({ mergeable, mergeStateStatus }) {
  const normalizedState = normalizeState(mergeStateStatus)
  const normalizedMergeable = normalizeMergeable(mergeable)

  // REST mergeable_state / GraphQL mergeStateStatus DIRTY is a conflict signal
  // even if mergeable is still lagging.
  if (normalizedState === 'DIRTY' || normalizedMergeable === 'CONFLICTING') {
    return {
      status: 'conflict',
      reason:
        'Pull request has merge conflicts with its base branch. Resolve the conflicts and push.',
    }
  }

  if (normalizedMergeable === 'UNKNOWN' || normalizedMergeable === null) {
    return {
      status: 'unknown',
      reason: 'GitHub has not finished computing mergeability yet (mergeable=UNKNOWN).',
    }
  }

  if (normalizedMergeable === 'MERGEABLE') {
    return {
      status: 'proceed',
      reason: `PR is mergeable with base (mergeStateStatus=${normalizedState || 'n/a'}).`,
    }
  }

  // Unexpected enum — fail open with a clear reason so flaky API values do not
  // block CI.
  return {
    status: 'proceed',
    reason: `Unrecognized mergeable value ${String(mergeable)}; proceeding (not a definitive conflict).`,
  }
}

/**
 * @param {MergeableValue} mergeable
 * @returns {'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | null}
 */
function normalizeMergeable(mergeable) {
  if (mergeable === true || mergeable === 'MERGEABLE') return 'MERGEABLE'
  if (mergeable === false || mergeable === 'CONFLICTING') return 'CONFLICTING'
  if (mergeable === null || mergeable === undefined || mergeable === 'UNKNOWN') return 'UNKNOWN'
  if (typeof mergeable === 'string') {
    const upper = mergeable.toUpperCase()
    if (upper === 'MERGEABLE' || upper === 'CONFLICTING' || upper === 'UNKNOWN') {
      return upper
    }
    // Unrecognized non-empty string — leave as uppercased token so evaluateMergeability
    // fails open rather than treating it as "still computing".
    return upper
  }
  return 'UNKNOWN'
}

/**
 * @param {MergeStateStatus} state
 * @returns {string}
 */
function normalizeState(state) {
  if (state === null || state === undefined || state === '') return ''
  return String(state).toUpperCase()
}

/**
 * Poll GitHub GraphQL until mergeable is definitive or attempts are exhausted.
 *
 * @param {object} options
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number} options.prNumber
 * @param {string} options.token
 * @param {number} [options.maxAttempts]
 * @param {number} [options.delayMs]
 * @param {(url: string, init: RequestInit) => Promise<Response>} [options.fetchImpl]
 * @param {string} [options.graphqlUrl]
 * @param {(ms: number) => Promise<void>} [options.sleepImpl]
 * @returns {Promise<{ status: 'proceed' | 'conflict' | 'unknown', reason: string, mergeable?: string, mergeStateStatus?: string, isDraft?: boolean }>}
 */
export async function pollPrMergeability({
  owner,
  repo,
  prNumber,
  token,
  maxAttempts = 15,
  delayMs = 2000,
  fetchImpl = globalThis.fetch,
  graphqlUrl = DEFAULT_GRAPHQL_URL,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (!owner || !repo || !prNumber || !token) {
    throw new Error('owner, repo, prNumber, and token are required')
  }

  let last =
    /** @type {{ status: 'proceed' | 'conflict' | 'unknown', reason: string, mergeable?: string, mergeStateStatus?: string, isDraft?: boolean }} */ ({
      status: 'unknown',
      reason: 'No mergeability response yet.',
    })

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const payload = await fetchMergeability({
      owner,
      repo,
      prNumber,
      token,
      fetchImpl,
      graphqlUrl,
    })
    last = {
      ...evaluateMergeability(payload),
      mergeable: payload.mergeable,
      mergeStateStatus: payload.mergeStateStatus,
      isDraft: payload.isDraft,
    }

    if (last.status !== 'unknown' || payload.isDraft) {
      return last
    }

    if (attempt < maxAttempts) {
      await sleepImpl(delayMs)
    }
  }

  return last
}

/**
 * @param {object} options
 * @param {string} options.owner
 * @param {string} options.repo
 * @param {number} options.prNumber
 * @param {string} options.token
 * @param {(url: string, init: RequestInit) => Promise<Response>} options.fetchImpl
 * @param {string} options.graphqlUrl
 */
async function fetchMergeability({ owner, repo, prNumber, token, fetchImpl, graphqlUrl }) {
  const query = `
    query($owner: String!, $name: String!, $number: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $number) {
          mergeable
          mergeStateStatus
          isDraft
          baseRefName
          headRefName
        }
      }
    }
  `

  const response = await fetchImpl(graphqlUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': USER_AGENT,
    },
    body: JSON.stringify({
      query,
      variables: { owner, name: repo, number: prNumber },
    }),
  })

  if (!response.ok) {
    const text = await response.text()
    throw new Error(`GitHub GraphQL HTTP ${response.status}: ${text.slice(0, 500)}`)
  }

  const body = await response.json()
  if (body.errors?.length) {
    throw new Error(`GitHub GraphQL errors: ${JSON.stringify(body.errors).slice(0, 500)}`)
  }

  const pr = body?.data?.repository?.pullRequest
  if (!pr) {
    throw new Error(`Pull request #${prNumber} not found in ${owner}/${repo}`)
  }

  return {
    mergeable: pr.mergeable,
    mergeStateStatus: pr.mergeStateStatus,
    isDraft: pr.isDraft === true,
    baseRefName: pr.baseRefName,
    headRefName: pr.headRefName,
  }
}
