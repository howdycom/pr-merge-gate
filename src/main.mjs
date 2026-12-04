import { appendFileSync, readFileSync } from 'node:fs'

import {
  errorMessage,
  evaluateHeadSha,
  evaluatePullRequest,
  getPullRequest,
  isBlocking,
  listOpenPullRequests,
  postStatus,
  readInputs,
  statusDescription,
  statusState,
  worstVerdict,
} from './gate.mjs'

const MERGE_GROUP_DESCRIPTION = 'Merge queue commit: each pull request passed this gate before it joined the queue.'

/**
 * @param {string | undefined} eventPath
 * @returns {Record<string, any> | null}
 */
function readEvent(eventPath) {
  if (!eventPath) return null
  try {
    return JSON.parse(readFileSync(eventPath, 'utf8'))
  } catch {
    return null
  }
}

/**
 * Read the pull request number from the triggering event, if it has one.
 *
 * @param {string | undefined} eventPath
 * @returns {number | null}
 */
export function pullRequestNumberFromEvent(eventPath) {
  const payload = readEvent(eventPath)
  const fromPr = payload?.pull_request?.number
  if (Number.isInteger(fromPr)) return fromPr
  const fromIssue = payload?.issue?.pull_request ? payload?.issue?.number : null
  return Number.isInteger(fromIssue) ? fromIssue : null
}

/**
 * @param {string | undefined} file
 * @param {Record<string, string>} values
 */
function writeOutputs(file, values) {
  if (!file) return
  appendFileSync(file, Object.entries(values).map(([key, value]) => `${key}=${value}\n`).join(''))
}

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function runUrl(env) {
  if (!env.GITHUB_SERVER_URL || !env.GITHUB_REPOSITORY || !env.GITHUB_RUN_ID) return ''
  return `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
}

/**
 * Action entry point. Returns the process exit code.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {{ fetchImpl?: typeof fetch, sleepImpl?: (ms: number) => Promise<void>, log?: (line: string) => void }} [deps]
 * @returns {Promise<number>}
 */
export async function run(env, deps = {}) {
  const log = deps.log ?? ((line) => console.log(line))

  let inputs
  try {
    inputs = readInputs(env, { pullRequestNumberFromEvent: pullRequestNumberFromEvent(env.GITHUB_EVENT_PATH) })
  } catch (error) {
    log(`::error::${errorMessage(error)}`)
    writeOutputs(env.GITHUB_OUTPUT, { result: 'error', mergeable: 'error', 'review-threads': 'error' })
    return 1
  }

  const gate = { ...inputs.gate, fetchImpl: deps.fetchImpl, sleepImpl: deps.sleepImpl, log }
  const targetUrl = runUrl(env)

  if (env.GITHUB_EVENT_NAME === 'merge_group') {
    return reportMergeGroup(env, gate, inputs.statusContext, targetUrl, log)
  }

  if (inputs.mode === 'sweep') {
    return sweep(gate, inputs.statusContext, targetUrl, log)
  }

  if (inputs.prNumber === null) {
    log('No pull request for this event and no pr-number input — nothing to check.')
    writeOutputs(env.GITHUB_OUTPUT, { result: 'skipped', mergeable: 'skipped', 'review-threads': 'skipped' })
    return 0
  }

  const verdict = await evaluatePullRequest(inputs.prNumber, gate)
  writeOutputs(env.GITHUB_OUTPUT, {
    result: verdict.result,
    mergeable: verdict.mergeable,
    'review-threads': verdict.review,
  })

  if (inputs.statusContext) {
    try {
      const { headSha } = await getPullRequest(inputs.prNumber, gate)
      const known = new Map([[inputs.prNumber, verdict]])
      const published = worstVerdict([verdict, ...(await evaluateHeadSha(headSha, gate, known))])
      await postStatus(
        {
          sha: headSha,
          context: inputs.statusContext,
          state: statusState(published.result, gate.failOnUnknown),
          description: statusDescription(published.result, published.blockingThreads),
          targetUrl,
        },
        gate,
      )
      log(`Posted status "${inputs.statusContext}" on ${headSha}.`)
    } catch (error) {
      const message = errorMessage(error)
      if (message.includes('HTTP 403')) {
        // Fork and Dependabot runs get a read-only token. The sweep posts for them.
        log(`::warning::Token cannot write statuses here (read-only token?). The scheduled sweep will post it. ${message}`)
      } else {
        log(`::error::Could not post commit status (does the job have statuses: write?): ${message}`)
        return 1
      }
    }
  }

  return inputs.failJob && isBlocking(verdict.result, gate.failOnUnknown) ? 1 : 0
}

/**
 * A merge queue tests a synthetic commit, and a required status must be
 * reported on it or the queue waits forever. Every pull request in the group
 * already passed this gate to enter the queue, so report success there.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {import('./gate.mjs').GateOptions} gate
 * @param {string} context
 * @param {string} targetUrl
 * @param {(line: string) => void} log
 * @returns {Promise<number>}
 */
async function reportMergeGroup(env, gate, context, targetUrl, log) {
  const sha = readEvent(env.GITHUB_EVENT_PATH)?.merge_group?.head_sha
  writeOutputs(env.GITHUB_OUTPUT, { result: 'proceed', mergeable: 'skipped', 'review-threads': 'skipped' })
  if (!context) {
    log('Merge queue commit — nothing to check.')
    return 0
  }
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    log('::error::merge_group event has no head_sha.')
    return 1
  }
  try {
    await postStatus({ sha, context, state: 'success', description: MERGE_GROUP_DESCRIPTION, targetUrl }, gate)
    log(`Posted status "${context}" on merge queue commit ${sha}.`)
    return 0
  } catch (error) {
    log(`::error::Could not post commit status on the merge queue commit: ${errorMessage(error)}`)
    return 1
  }
}

/**
 * Re-evaluate every open pull request and refresh its commit status. Resolving
 * a review thread in the GitHub UI fires no Actions event, so a schedule is the
 * only way a failed status turns green without a new push. An unchanged status
 * is not posted again: GitHub allows 1000 statuses per SHA and context.
 *
 * @param {import('./gate.mjs').GateOptions} gate
 * @param {string} context
 * @param {string} targetUrl
 * @param {(line: string) => void} log
 * @returns {Promise<number>}
 */
async function sweep(gate, context, targetUrl, log) {
  let numbers
  try {
    numbers = await listOpenPullRequests(gate)
  } catch (error) {
    log(`::error::Could not list open pull requests: ${errorMessage(error)}`)
    return 1
  }
  log(`Sweeping ${numbers.length} open pull request(s).`)

  /** @type {Map<number, Awaited<ReturnType<typeof evaluatePullRequest>>>} */
  const known = new Map()
  /** @type {Set<string>} */
  const posted = new Set()
  let failures = 0
  for (const prNumber of numbers) {
    try {
      const { headSha } = await getPullRequest(prNumber, gate)
      if (posted.has(headSha)) continue
      if (!known.has(prNumber)) known.set(prNumber, await evaluatePullRequest(prNumber, gate))
      const own = /** @type {Awaited<ReturnType<typeof evaluatePullRequest>>} */ (known.get(prNumber))
      const verdict = worstVerdict([own, ...(await evaluateHeadSha(headSha, gate, known))])
      await postStatus(
        {
          sha: headSha,
          context,
          state: statusState(verdict.result, gate.failOnUnknown),
          description: statusDescription(verdict.result, verdict.blockingThreads),
          targetUrl,
        },
        gate,
      )
      posted.add(headSha)
    } catch (error) {
      failures += 1
      log(`::warning::PR #${prNumber}: ${errorMessage(error)}`)
    }
  }
  return failures > 0 ? 1 : 0
}
