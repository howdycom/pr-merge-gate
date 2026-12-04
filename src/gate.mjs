/**
 * Orchestration: run the merge-conflict and review-thread checks for one pull
 * request, combine them into one verdict, and optionally post a commit status.
 *
 * Everything here talks to the GitHub API only. Nothing checks out or runs
 * code from the pull request, so the token's permissions are never exposed to
 * the head branch.
 */

import { DEFAULT_GRAPHQL_URL, pollPrMergeability } from './mergeable.mjs'
import {
  DEFAULT_MODE,
  RESOLVE_ONLY_MODE,
  evaluateReviewThreads,
  fetchReviewThreads,
  neutralize,
} from './review-threads.mjs'

const MAX_LISTED_THREADS = 10
const STATUS_DESCRIPTION_MAX = 140
const STATUS_PAGE_SIZE = 100
const STATUS_MAX_PAGES = 10
const SWEEP_PAGE_SIZE = 100
const SWEEP_MAX_PAGES = 10
const USER_AGENT = 'pr-merge-gate'

/**
 * @typedef {object} GateOptions
 * @property {string} owner
 * @property {string} repo
 * @property {string} token
 * @property {boolean} checkConflicts
 * @property {boolean} failOnUnknown
 * @property {'enforce' | 'warn' | 'off'} reviewThreads
 * @property {string} reviewThreadsMode
 * @property {boolean} ignoreOutdated
 * @property {boolean} includeDraft
 * @property {string[]} skipBaseRefs
 * @property {number} maxAttempts
 * @property {number} delayMs
 * @property {string} apiUrl
 * @property {string} graphqlUrl
 * @property {typeof fetch} [fetchImpl]
 * @property {(ms: number) => Promise<void>} [sleepImpl]
 * @property {(line: string) => void} log
 */

/**
 * @typedef {'proceed' | 'conflict' | 'unresolved-comments' | 'unknown' | 'skipped' | 'error'} GateResult
 */

/**
 * Combine the two module statuses into one result. Review-thread blocks win
 * over mergeability so the author sees the comment list first.
 *
 * @param {string} mergeable proceed | conflict | unknown | skipped | error
 * @param {string} review proceed | unresolved | warn | skipped | error
 * @returns {GateResult}
 */
export function combineResult(mergeable, review) {
  if (review === 'unresolved') return 'unresolved-comments'
  if (mergeable === 'conflict' || mergeable === 'error') return mergeable
  if (review === 'error') return 'error'
  if (mergeable === 'unknown') return 'unknown'
  if (mergeable === 'skipped' && review === 'skipped') return 'skipped'
  return 'proceed'
}

/**
 * @param {GateResult} result
 * @param {boolean} failOnUnknown
 * @returns {boolean}
 */
export function isBlocking(result, failOnUnknown) {
  if (result === 'unknown') return failOnUnknown
  return result === 'conflict' || result === 'unresolved-comments' || result === 'error'
}

/**
 * @param {GateResult} result
 * @param {boolean} failOnUnknown
 * @returns {'success' | 'failure' | 'error'}
 */
export function statusState(result, failOnUnknown) {
  if (result === 'error') return 'error'
  return isBlocking(result, failOnUnknown) ? 'failure' : 'success'
}

/**
 * @param {GateResult} result
 * @param {number} blockingThreads
 * @returns {string}
 */
export function statusDescription(result, blockingThreads) {
  const text = {
    proceed: 'No merge conflicts and no review threads waiting on the author.',
    skipped: 'Checks skipped.',
    unknown: 'GitHub has not finished computing mergeability.',
    conflict: 'This pull request has merge conflicts with its base branch.',
    'unresolved-comments': `${blockingThreads} review thread(s) need a reply or a resolve.`,
    error: 'The gate could not reach the GitHub API. Re-run the check.',
  }[result]
  return text.slice(0, STATUS_DESCRIPTION_MAX)
}

/**
 * Evaluate one pull request. Drafts are skipped entirely (conflicts and review
 * threads) unless `includeDraft` is set: a draft cannot be merged anyway.
 *
 * @param {number} prNumber
 * @param {GateOptions} options
 * @returns {Promise<{ result: GateResult, mergeable: string, review: string, blockingThreads: number }>}
 */
export async function evaluatePullRequest(prNumber, options) {
  const { log } = options
  const conflicts = options.checkConflicts
    ? await checkMergeable(prNumber, options)
    : { status: 'skipped', isDraft: false }
  if (conflicts.isDraft && !options.includeDraft) {
    log('Pull request is a draft — merge gate not enforced.')
    log(`pr_merge_gate_verdict pr=${prNumber} result=skipped mergeable=skipped review_threads=skipped`)
    return { result: 'skipped', mergeable: 'skipped', review: 'skipped', blockingThreads: 0 }
  }
  const mergeable = conflicts.status
  const { review, blockingThreads } =
    options.reviewThreads === 'off'
      ? { review: 'skipped', blockingThreads: 0 }
      : await checkReviewThreads(prNumber, options)
  const result = combineResult(mergeable, review)
  log(`pr_merge_gate_verdict pr=${prNumber} result=${result} mergeable=${mergeable} review_threads=${review}`)
  return { result, mergeable, review, blockingThreads }
}

const SEVERITY = /** @type {const} */ ({
  skipped: 0,
  proceed: 1,
  unknown: 2,
  conflict: 3,
  'unresolved-comments': 4,
  error: 5,
})

/**
 * Pick the verdict that must win when several pull requests share one head
 * commit. A commit status is stored per SHA, not per pull request, so the most
 * severe verdict is the only safe one to publish.
 *
 * @template {{ result: GateResult }} T
 * @param {T[]} verdicts
 * @returns {T}
 */
export function worstVerdict(verdicts) {
  return verdicts.reduce((worst, next) => (SEVERITY[next.result] > SEVERITY[worst.result] ? next : worst))
}

/**
 * Evaluate every open pull request whose head is `sha` and return the most
 * severe verdict, so pull requests that share a commit cannot overwrite one
 * another's status. `known` holds verdicts already computed in this run.
 *
 * @param {string} sha
 * @param {GateOptions} options
 * @param {Map<number, Awaited<ReturnType<typeof evaluatePullRequest>>>} known
 */
export async function evaluateHeadSha(sha, options, known) {
  const list = await rest('GET', `/repos/${options.owner}/${options.repo}/commits/${sha}/pulls`, options)
  const numbers = (Array.isArray(list) ? list : [])
    .filter((pr) => pr?.state === 'open' && pr?.head?.sha === sha && Number.isInteger(pr?.number))
    .map((pr) => pr.number)
  /** @type {Awaited<ReturnType<typeof evaluatePullRequest>>[]} */
  const verdicts = []
  for (const prNumber of numbers) {
    if (!known.has(prNumber)) known.set(prNumber, await evaluatePullRequest(prNumber, options))
    verdicts.push(/** @type {Awaited<ReturnType<typeof evaluatePullRequest>>} */ (known.get(prNumber)))
  }
  return verdicts
}

/**
 * @param {number} prNumber
 * @param {GateOptions} options
 * @returns {Promise<{ status: string, isDraft: boolean }>}
 */
async function checkMergeable(prNumber, options) {
  const { log } = options
  try {
    const outcome = await pollPrMergeability({
      owner: options.owner,
      repo: options.repo,
      prNumber,
      token: options.token,
      maxAttempts: options.maxAttempts,
      delayMs: options.delayMs,
      fetchImpl: options.fetchImpl,
      sleepImpl: options.sleepImpl,
      graphqlUrl: options.graphqlUrl,
    })
    if (outcome.isDraft && !options.includeDraft) {
      return { status: 'skipped', isDraft: true }
    }
    if (outcome.status === 'conflict') {
      log(`::error::${outcome.reason}`)
    } else if (outcome.status === 'unknown') {
      const level = options.failOnUnknown ? 'error' : 'warning'
      log(`::${level}::${outcome.reason} Gave up after ${options.maxAttempts} attempts.`)
    } else {
      log(outcome.reason)
    }
    return { status: outcome.status, isDraft: false }
  } catch (error) {
    log(`::error::Failed to read mergeability: ${errorMessage(error)}`)
    return { status: 'error', isDraft: false }
  }
}

/**
 * @param {number} prNumber
 * @param {GateOptions} options
 * @returns {Promise<{ review: string, blockingThreads: number }>}
 */
async function checkReviewThreads(prNumber, options) {
  const { log } = options
  try {
    const fetched = await fetchReviewThreads({
      owner: options.owner,
      repo: options.repo,
      prNumber,
      token: options.token,
      fetchImpl: options.fetchImpl,
      graphqlUrl: options.graphqlUrl,
    })
    const outcome = evaluateReviewThreads({
      prAuthor: fetched.prAuthor,
      isDraft: fetched.isDraft,
      baseRef: fetched.baseRef,
      threads: fetched.threads,
      mode: options.reviewThreadsMode,
      ignoreOutdated: options.ignoreOutdated,
      includeDraft: options.includeDraft,
      skipBaseRefs: options.skipBaseRefs,
    })
    if (outcome.status !== 'unresolved') {
      log(outcome.reason)
      return { review: outcome.status, blockingThreads: 0 }
    }
    if (options.reviewThreads === 'warn') {
      log(`::warning::${outcome.reason} (review-threads: warn — not blocking.)`)
      logBlockingThreads(outcome.blocking, log)
      return { review: 'warn', blockingThreads: outcome.blocking.length }
    }
    log(`::error::${outcome.reason}`)
    logBlockingThreads(outcome.blocking, log)
    return { review: 'unresolved', blockingThreads: outcome.blocking.length }
  } catch (error) {
    log(`::error::Failed to read review threads: ${errorMessage(error)}`)
    return { review: 'error', blockingThreads: 0 }
  }
}

/**
 * @param {Array<{ path: string, line: number | null, lastCommentAuthor: string, url: string, excerpt: string }>} blocking
 * @param {(line: string) => void} log
 */
function logBlockingThreads(blocking, log) {
  for (const thread of blocking.slice(0, MAX_LISTED_THREADS)) {
    const where = neutralize(thread.line === null ? thread.path : `${thread.path}:${thread.line}`)
    const who = neutralize(thread.lastCommentAuthor || 'unknown')
    log(`  - ${where} — last comment by @${who}${thread.url ? ` (${neutralize(thread.url)})` : ''}`)
    if (thread.excerpt) {
      log(`      "${thread.excerpt}"`)
    }
  }
  if (blocking.length > MAX_LISTED_THREADS) {
    log(`  ...and ${blocking.length - MAX_LISTED_THREADS} more.`)
  }
}

/**
 * Minimal REST helper.
 *
 * @param {string} method
 * @param {string} pathname
 * @param {GateOptions} options
 * @param {unknown} [body]
 * @returns {Promise<unknown>}
 */
async function rest(method, pathname, options, body) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const response = await fetchImpl(`${options.apiUrl}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${options.token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': USER_AGENT,
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(`GitHub REST ${method} ${pathname} HTTP ${response.status}: ${text.slice(0, 300)}`)
  }
  return response.json()
}

/**
 * @param {number} prNumber
 * @param {GateOptions} options
 * @returns {Promise<{ headSha: string, state: string }>}
 */
export async function getPullRequest(prNumber, options) {
  const pr = /** @type {{ head?: { sha?: string }, state?: string }} */ (
    await rest('GET', `/repos/${options.owner}/${options.repo}/pulls/${prNumber}`, options)
  )
  return { headSha: pr?.head?.sha ?? '', state: pr?.state ?? '' }
}

/**
 * Latest commit status for one context, or null when that context has none.
 * The combined-status endpoint returns the newest status per context.
 * Callers skip a POST when this already matches, because GitHub keeps at
 * most 1000 statuses per SHA and context.
 *
 * @param {string} sha
 * @param {string} context
 * @param {GateOptions} options
 * @returns {Promise<{ state: string, description: string } | null>}
 */
export async function latestStatus(sha, context, options) {
  for (let page = 1; page <= STATUS_MAX_PAGES; page++) {
    const body = /** @type {{ statuses?: unknown, total_count?: unknown } | null} */ (
      await rest(
        'GET',
        `/repos/${options.owner}/${options.repo}/commits/${sha}/status?per_page=${STATUS_PAGE_SIZE}&page=${page}`,
        options,
      )
    )
    const statuses = Array.isArray(body?.statuses) ? body.statuses : []
    const match = statuses.find((status) => status?.context === context)
    if (match) {
      return {
        state: typeof match.state === 'string' ? match.state : '',
        description: typeof match.description === 'string' ? match.description : '',
      }
    }
    const total = typeof body?.total_count === 'number' ? body.total_count : statuses.length
    if (statuses.length === 0 || page * STATUS_PAGE_SIZE >= total) return null
  }
  return null
}

/**
 * Post a commit status on the pull request head. Does nothing when the
 * latest status for this context already has the same state and description.
 *
 * @param {object} input
 * @param {string} input.sha
 * @param {string} input.context
 * @param {'success' | 'failure' | 'error'} input.state
 * @param {string} input.description
 * @param {string} input.targetUrl
 * @param {GateOptions} options
 */
export async function postStatus({ sha, context, state, description, targetUrl }, options) {
  const current = await latestStatus(sha, context, options)
  if (current && current.state === state && current.description === description) {
    options.log(`Status "${context}" on ${sha} is already ${state} with the same description; not posting again.`)
    return
  }
  await rest('POST', `/repos/${options.owner}/${options.repo}/statuses/${sha}`, options, {
    state,
    context,
    description,
    target_url: targetUrl || undefined,
  })
}

/**
 * List open pull request numbers (capped so a huge backlog cannot run away).
 *
 * @param {GateOptions} options
 * @returns {Promise<number[]>}
 */
export async function listOpenPullRequests(options) {
  /** @type {number[]} */
  const numbers = []
  for (let page = 1; page <= SWEEP_MAX_PAGES; page++) {
    const list = await rest(
      'GET',
      `/repos/${options.owner}/${options.repo}/pulls?state=open&per_page=${SWEEP_PAGE_SIZE}&page=${page}`,
      options,
    )
    if (!Array.isArray(list)) break
    for (const pr of list) {
      if (Number.isInteger(pr?.number)) numbers.push(pr.number)
    }
    if (list.length < SWEEP_PAGE_SIZE) break
  }
  return numbers
}

/**
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Parse and validate action inputs from the environment the runner provides.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {{ pullRequestNumberFromEvent?: number | null }} [extra]
 */
export function readInputs(env, extra = {}) {
  const input = (/** @type {string} */ name) => (env[`INPUT_${name.toUpperCase()}`] ?? '').trim()
  const bool = (/** @type {string} */ name, /** @type {boolean} */ fallback) => {
    const value = input(name).toLowerCase()
    if (value === '') return fallback
    if (value === 'true') return true
    if (value === 'false') return false
    throw new Error(`Input ${name} must be true or false, got "${value}".`)
  }
  const int = (/** @type {string} */ name, /** @type {number} */ fallback, /** @type {number} */ max) => {
    const value = input(name)
    if (value === '') return fallback
    const parsed = Number(value)
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > max) {
      throw new Error(`Input ${name} must be an integer between 0 and ${max}, got "${value}".`)
    }
    return parsed
  }

  const mode = input('mode').toLowerCase() || 'check'
  if (mode !== 'check' && mode !== 'sweep') {
    throw new Error(`Input mode must be check or sweep, got "${mode}".`)
  }

  const reviewThreads = input('review-threads').toLowerCase() || 'enforce'
  if (reviewThreads !== 'enforce' && reviewThreads !== 'warn' && reviewThreads !== 'off') {
    throw new Error(`Input review-threads must be enforce, warn or off, got "${reviewThreads}".`)
  }

  const reviewThreadsMode = input('review-threads-mode').toLowerCase() || DEFAULT_MODE
  if (reviewThreadsMode !== DEFAULT_MODE && reviewThreadsMode !== RESOLVE_ONLY_MODE) {
    throw new Error(
      `Input review-threads-mode must be ${DEFAULT_MODE} or ${RESOLVE_ONLY_MODE}, got "${reviewThreadsMode}".`,
    )
  }

  const prRaw = input('pr-number')
  /** @type {number | null} */
  let prNumber = null
  if (prRaw !== '') {
    prNumber = Number(prRaw)
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error(`Input pr-number must be a positive integer, got "${prRaw}".`)
    }
  } else if (extra.pullRequestNumberFromEvent) {
    prNumber = extra.pullRequestNumberFromEvent
  }

  const [owner, repo] = (env.GITHUB_REPOSITORY ?? '').split('/')
  if (!owner || !repo) throw new Error('GITHUB_REPOSITORY must be set to owner/repo.')

  const token = input('github-token')
  if (!token) throw new Error('Input github-token is required.')

  const statusContext = input('status-context')
  if (mode === 'sweep' && !statusContext) {
    throw new Error('mode: sweep needs status-context, because it reports through commit statuses.')
  }

  return {
    mode,
    prNumber,
    statusContext,
    failJob: bool('fail-job', true),
    gate: {
      owner,
      repo,
      token,
      checkConflicts: bool('check-conflicts', true),
      failOnUnknown: bool('fail-on-unknown', false),
      reviewThreads: /** @type {'enforce' | 'warn' | 'off'} */ (reviewThreads),
      reviewThreadsMode,
      ignoreOutdated: bool('ignore-outdated', false),
      includeDraft: bool('include-draft', false),
      skipBaseRefs: input('skip-base-refs')
        .split(/[\s,]+/)
        .map((ref) => ref.trim())
        .filter(Boolean),
      maxAttempts: Math.max(1, int('max-attempts', 15, 60)),
      delayMs: int('delay-seconds', 2, 30) * 1000,
      apiUrl: (env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, ''),
      graphqlUrl: env.GITHUB_GRAPHQL_URL || DEFAULT_GRAPHQL_URL,
    },
  }
}
