import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'

import {
  combineResult,
  errorMessage,
  isBlocking,
  readInputs,
  statusDescription,
  statusState,
  worstVerdict,
} from '../src/gate.mjs'
import { pullRequestNumberFromEvent, run } from '../src/main.mjs'
import { fakeFetch, mergeableBody, noSleep, thread, threadsBody } from './helpers.mjs'

function setup(inputs = {}, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pr-merge-gate-'))
  const output = join(dir, 'output')
  writeFileSync(output, '')
  const env = {
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_OUTPUT: output,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '9',
    'INPUT_GITHUB-TOKEN': 't',
    'INPUT_DELAY-SECONDS': '0',
    'INPUT_MAX-ATTEMPTS': '2',
    ...Object.fromEntries(Object.entries(inputs).map(([key, value]) => [`INPUT_${key.toUpperCase()}`, value])),
    ...extraEnv,
  }
  const lines = []
  return { env, dir, lines, log: (line) => lines.push(line), outputs: () => readFileSync(output, 'utf8') }
}

const cleanRoutes = {
  mergeable: () => mergeableBody({}),
  threads: () => threadsBody({ threads: [] }),
}

describe('pure helpers', () => {
  it('combines module statuses', () => {
    assert.equal(combineResult('conflict', 'unresolved'), 'unresolved-comments')
    assert.equal(combineResult('conflict', 'proceed'), 'conflict')
    assert.equal(combineResult('error', 'proceed'), 'error')
    assert.equal(combineResult('proceed', 'error'), 'error')
    assert.equal(combineResult('unknown', 'proceed'), 'unknown')
    assert.equal(combineResult('skipped', 'skipped'), 'skipped')
    assert.equal(combineResult('proceed', 'warn'), 'proceed')
  })

  it('maps results to blocking, status state and description', () => {
    assert.equal(isBlocking('unknown', false), false)
    assert.equal(isBlocking('unknown', true), true)
    assert.equal(statusState('error', false), 'error')
    assert.equal(statusState('conflict', false), 'failure')
    assert.equal(statusState('proceed', false), 'success')
    assert.match(statusDescription('unresolved-comments', 3), /^3 review/)
    assert.equal(errorMessage('plain'), 'plain')
  })
})

describe('readInputs', () => {
  it('validates every enumerated and numeric input', () => {
    for (const bad of [
      { mode: 'nope' },
      { 'review-threads': 'maybe' },
      { 'review-threads-mode': 'x' },
      { 'pr-number': '-1' },
      { 'fail-job': 'yes' },
      { 'max-attempts': '999' },
      { 'github-token': '' },
      { mode: 'sweep' },
    ]) {
      assert.throws(() => readInputs(setup(bad).env))
    }
    assert.throws(() => readInputs({ ...setup().env, GITHUB_REPOSITORY: '' }), /owner\/repo/)
  })

  it('parses lists and defaults', () => {
    const inputs = readInputs(setup({ 'skip-base-refs': 'main, uat\nrelease', 'pr-number': '5' }).env)
    assert.deepEqual(inputs.gate.skipBaseRefs, ['main', 'uat', 'release'])
    assert.equal(inputs.prNumber, 5)
    assert.equal(inputs.gate.apiUrl, 'https://api.github.com')
    const fromEvent = readInputs({ ...setup().env, GITHUB_API_URL: 'https://ghe/api/v3/' }, { pullRequestNumberFromEvent: 8 })
    assert.equal(fromEvent.prNumber, 8)
    assert.equal(fromEvent.gate.apiUrl, 'https://ghe/api/v3')
    assert.equal(readInputs(setup({ 'max-attempts': '0', 'include-draft': 'false' }).env).gate.maxAttempts, 1)
  })
})

describe('pullRequestNumberFromEvent', () => {
  it('reads pull_request and issue_comment payloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'evt-'))
    const write = (payload) => {
      const file = join(dir, `${Math.random()}.json`)
      writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload))
      return file
    }
    assert.equal(pullRequestNumberFromEvent(write({ pull_request: { number: 4 } })), 4)
    assert.equal(pullRequestNumberFromEvent(write({ issue: { number: 6, pull_request: {} } })), 6)
    assert.equal(pullRequestNumberFromEvent(write({ issue: { number: 6 } })), null)
    assert.equal(pullRequestNumberFromEvent(write('not json')), null)
    assert.equal(pullRequestNumberFromEvent(undefined), null)
  })
})

describe('run: check mode', () => {
  it('fails fast on bad inputs', async () => {
    const ctx = setup({ mode: 'bad' })
    assert.equal(await run(ctx.env, { log: ctx.log }), 1)
    assert.match(ctx.outputs(), /result=error/)
  })

  it('skips when there is no pull request', async () => {
    const ctx = setup()
    assert.equal(await run(ctx.env, { log: ctx.log }), 0)
    assert.match(ctx.outputs(), /result=skipped/)
  })

  it('passes a clean pull request', async () => {
    const ctx = setup({ 'pr-number': '1' })
    const { impl } = fakeFetch(cleanRoutes)
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
    assert.match(ctx.outputs(), /result=proceed\nmergeable=proceed\nreview-threads=proceed/)
  })

  it('fails on a conflict and on unanswered threads, listing them safely', async () => {
    const ctx = setup({ 'pr-number': '1' })
    const many = Array.from({ length: 11 }, () => thread({ authors: ['bob'], body: '::warning::pwn' }))
    many[0] = { ...many[0], line: null }
    many[1] = { ...many[1], comments: { nodes: [{ body: '', createdAt: '2026-01-01T00:00:00Z', author: null }] } }
    const { impl } = fakeFetch({
      mergeable: () => mergeableBody({ mergeable: 'CONFLICTING' }),
      threads: () => threadsBody({ threads: many }),
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 1)
    assert.match(ctx.outputs(), /result=unresolved-comments\nmergeable=conflict/)
    assert.ok(ctx.lines.some((line) => line.includes('and 1 more')))
    assert.ok(ctx.lines.some((line) => line.includes('last comment by @unknown')))
    assert.ok(!ctx.lines.some((line) => line.trimStart().startsWith('"::')))
  })

  it('only warns in warn mode and skips review threads when off', async () => {
    const warn = setup({ 'pr-number': '1', 'review-threads': 'warn', 'check-conflicts': 'false' })
    const { impl } = fakeFetch({ threads: () => threadsBody({ threads: [thread({ authors: ['bob'] })] }) })
    assert.equal(await run(warn.env, { log: warn.log, fetchImpl: impl }), 0)
    assert.match(warn.outputs(), /review-threads=warn/)

    const off = setup({ 'pr-number': '1', 'review-threads': 'off', 'check-conflicts': 'false' })
    assert.equal(await run(off.env, { log: off.log, fetchImpl: impl }), 0)
    assert.match(off.outputs(), /result=skipped/)
  })

  it('treats unknown as pass unless fail-on-unknown, and reports API errors', async () => {
    const unknownRoutes = { mergeable: () => mergeableBody({ mergeable: 'UNKNOWN' }), threads: cleanRoutes.threads }
    const lenient = setup({ 'pr-number': '1' })
    assert.equal(await run(lenient.env, { log: lenient.log, fetchImpl: fakeFetch(unknownRoutes).impl, sleepImpl: noSleep }), 0)
    const strict = setup({ 'pr-number': '1', 'fail-on-unknown': 'true' })
    assert.equal(await run(strict.env, { log: strict.log, fetchImpl: fakeFetch(unknownRoutes).impl, sleepImpl: noSleep }), 1)

    const broken = setup({ 'pr-number': '1' })
    const { impl } = fakeFetch({ mergeable: () => ({ status: 500, text: 'x' }), threads: () => ({ status: 500, text: 'x' }) })
    assert.equal(await run(broken.env, { log: broken.log, fetchImpl: impl, sleepImpl: noSleep }), 1)
    assert.match(broken.outputs(), /result=error/)
  })

  it('does not fail the job when fail-job is false', async () => {
    const ctx = setup({ 'pr-number': '1', 'fail-job': 'false' })
    const { impl } = fakeFetch({ ...cleanRoutes, mergeable: () => mergeableBody({ mergeable: 'CONFLICTING' }) })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
  })

  it('posts a commit status on the head sha', async () => {
    const ctx = setup({ 'pr-number': '1', 'status-context': 'pr-merge-gate' })
    /** @type {unknown[]} */
    const posted = []
    const { impl } = fakeFetch({
      ...cleanRoutes,
      rest: {
        'GET /repos/o/r/pulls/1': () => ({ head: { sha: 'abc' }, state: 'open' }),
        'POST /repos/o/r/statuses/abc': (body) => {
          posted.push(body)
          return {}
        },
      },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
    assert.deepEqual(posted, [
      {
        state: 'success',
        context: 'pr-merge-gate',
        description: 'No merge conflicts and no review threads waiting on the author.',
        target_url: 'https://github.com/o/r/actions/runs/9',
      },
    ])
  })

  it('fails when the status cannot be posted, and omits target_url without run info', async () => {
    const ctx = setup({ 'pr-number': '1', 'status-context': 'gate' }, { GITHUB_RUN_ID: '' })
    const { impl } = fakeFetch({ ...cleanRoutes, rest: { 'GET /repos/o/r/pulls/1': () => ({}) } })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 1)
    assert.ok(ctx.lines.some((line) => line.includes('statuses: write')))
  })
})

describe('run: read-only token', () => {
  it('warns instead of failing when the status write is forbidden', async () => {
    const ctx = setup({ 'pr-number': '1', 'status-context': 'gate' })
    const { impl } = fakeFetch({
      ...cleanRoutes,
      rest: {
        'GET /repos/o/r/pulls/1': () => ({ head: { sha: 'abc' } }),
        'POST /repos/o/r/statuses/abc': () => ({ status: 403, text: 'Resource not accessible by integration' }),
      },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
    assert.ok(ctx.lines.some((line) => line.startsWith('::warning::Token cannot write statuses')))
  })
})

describe('run: sweep mode', () => {
  it('refreshes the status of every open pull request', async () => {
    const ctx = setup({ mode: 'sweep', 'status-context': 'gate' })
    const posted = []
    const firstPage = Array.from({ length: 100 }, (_, index) => ({ number: index + 1 }))
    const { impl } = fakeFetch({
      ...cleanRoutes,
      rest: {
        'GET /repos/o/r/pulls?state=open&per_page=100&page=1': () => firstPage,
        'GET /repos/o/r/pulls?state=open&per_page=100&page=2': () => [{ number: 101 }, { number: 'x' }],
        ...Object.fromEntries(
          Array.from({ length: 101 }, (_, index) => [`GET /repos/o/r/pulls/${index + 1}`, () => ({ head: { sha: `s${index + 1}` } })]),
        ),
        ...Object.fromEntries(
          Array.from({ length: 101 }, (_, index) => [
            `POST /repos/o/r/statuses/s${index + 1}`,
            (body) => {
              posted.push(body)
              return {}
            },
          ]),
        ),
      },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
    assert.equal(posted.length, 101)
  })

  it('reports per-PR failures and list failures', async () => {
    const ctx = setup({ mode: 'sweep', 'status-context': 'gate' })
    const { impl } = fakeFetch({
      ...cleanRoutes,
      rest: { 'GET /repos/o/r/pulls?state=open&per_page=100&page=1': () => [{ number: 1 }] },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 1)
    assert.ok(ctx.lines.some((line) => line.startsWith('::warning::PR #1')))

    const listFail = setup({ mode: 'sweep', 'status-context': 'gate' })
    assert.equal(await run(listFail.env, { log: listFail.log, fetchImpl: fakeFetch({}).impl }), 1)

    const notArray = setup({ mode: 'sweep', 'status-context': 'gate' })
    const { impl: objImpl } = fakeFetch({ rest: { 'GET /repos/o/r/pulls?state=open&per_page=100&page=1': () => ({}) } })
    assert.equal(await run(notArray.env, { log: notArray.log, fetchImpl: objImpl }), 0)
  })
})

describe('drafts', () => {
  it('skips a draft entirely, conflicts included, unless include-draft', async () => {
    const draftRoutes = {
      mergeable: () => mergeableBody({ mergeable: 'CONFLICTING', isDraft: true }),
      threads: () => threadsBody({ isDraft: true, threads: [thread({ authors: ['bob'] })] }),
    }
    const skipped = setup({ 'pr-number': '1' })
    assert.equal(await run(skipped.env, { log: skipped.log, fetchImpl: fakeFetch(draftRoutes).impl, sleepImpl: noSleep }), 0)
    assert.match(skipped.outputs(), /result=skipped\nmergeable=skipped\nreview-threads=skipped/)

    const included = setup({ 'pr-number': '1', 'include-draft': 'true' })
    assert.equal(await run(included.env, { log: included.log, fetchImpl: fakeFetch(draftRoutes).impl, sleepImpl: noSleep }), 1)
    assert.match(included.outputs(), /result=unresolved-comments\nmergeable=conflict/)
  })

  it('does not keep polling a draft whose mergeability is unknown', async () => {
    const ctx = setup({ 'pr-number': '1', 'max-attempts': '5' })
    const { impl, calls } = fakeFetch({ mergeable: () => mergeableBody({ mergeable: 'UNKNOWN', isDraft: true }) })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
    assert.equal(calls.length, 1)
  })
})

describe('shared head commits', () => {
  it('picks the most severe verdict', () => {
    const pick = worstVerdict([{ result: 'proceed' }, { result: 'unresolved-comments' }, { result: 'skipped' }])
    assert.equal(pick.result, 'unresolved-comments')
  })

  it('publishes the worst verdict of every open PR on the same head commit', async () => {
    const ctx = setup({ 'pr-number': '1', 'status-context': 'gate' })
    const posted = []
    const { impl } = fakeFetch({
      mergeable: () => mergeableBody({}),
      threads: ({ number }) =>
        number === 2
          ? threadsBody({ baseRefName: 'develop', threads: [thread({ authors: ['bob'] })] })
          : threadsBody({ baseRefName: 'main' }),
      rest: {
        'GET /repos/o/r/pulls/1': () => ({ head: { sha: 'abc' } }),
        'GET /repos/o/r/commits/abc/pulls': () => [
          { number: 1, state: 'open', head: { sha: 'abc' } },
          { number: 2, state: 'open', head: { sha: 'abc' } },
          { number: 3, state: 'closed', head: { sha: 'abc' } },
          { number: 4, state: 'open', head: { sha: 'other' } },
        ],
        'POST /repos/o/r/statuses/abc': (body) => {
          posted.push(body)
          return {}
        },
      },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
    assert.equal(posted[0].state, 'failure')
    assert.match(posted[0].description, /^1 review thread/)
  })

  it('tolerates a non-array commit pulls response', async () => {
    const ctx = setup({ 'pr-number': '1', 'status-context': 'gate' })
    const { impl } = fakeFetch({
      ...cleanRoutes,
      rest: {
        'GET /repos/o/r/pulls/1': () => ({ head: { sha: 'abc' } }),
        'GET /repos/o/r/commits/abc/pulls': () => ({}),
        'POST /repos/o/r/statuses/abc': () => ({}),
      },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
  })

  it('posts once per head commit during a sweep', async () => {
    const ctx = setup({ mode: 'sweep', 'status-context': 'gate' })
    const posted = []
    const { impl } = fakeFetch({
      ...cleanRoutes,
      rest: {
        'GET /repos/o/r/pulls?state=open&per_page=100&page=1': () => [{ number: 1 }, { number: 2 }],
        'GET /repos/o/r/pulls/1': () => ({ head: { sha: 'abc' } }),
        'GET /repos/o/r/pulls/2': () => ({ head: { sha: 'abc' } }),
        'GET /repos/o/r/commits/abc/pulls': () => [
          { number: 1, state: 'open', head: { sha: 'abc' } },
          { number: 2, state: 'open', head: { sha: 'abc' } },
        ],
        'POST /repos/o/r/statuses/abc': (body) => {
          posted.push(body)
          return {}
        },
      },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl, sleepImpl: noSleep }), 0)
    assert.equal(posted.length, 1)
  })
})

describe('merge queue', () => {
  const SHA = 'a'.repeat(40)
  function mergeGroupEnv(inputs, payload) {
    const ctx = setup(inputs, { GITHUB_EVENT_NAME: 'merge_group' })
    const file = join(ctx.dir, 'event.json')
    writeFileSync(file, JSON.stringify(payload))
    ctx.env.GITHUB_EVENT_PATH = file
    return ctx
  }

  it('reports success on the merge queue commit', async () => {
    const ctx = mergeGroupEnv({ 'status-context': 'gate' }, { merge_group: { head_sha: SHA } })
    const posted = []
    const { impl } = fakeFetch({
      rest: {
        [`POST /repos/o/r/statuses/${SHA}`]: (body) => {
          posted.push(body)
          return {}
        },
      },
    })
    assert.equal(await run(ctx.env, { log: ctx.log, fetchImpl: impl }), 0)
    assert.equal(posted[0].state, 'success')
    assert.match(ctx.outputs(), /result=proceed/)
  })

  it('does nothing without a status context, and fails on a bad payload or API error', async () => {
    const none = mergeGroupEnv({}, { merge_group: { head_sha: SHA } })
    assert.equal(await run(none.env, { log: none.log, fetchImpl: fakeFetch({}).impl }), 0)

    const bad = mergeGroupEnv({ 'status-context': 'gate' }, { merge_group: {} })
    assert.equal(await run(bad.env, { log: bad.log, fetchImpl: fakeFetch({}).impl }), 1)

    const failing = mergeGroupEnv({ 'status-context': 'gate' }, { merge_group: { head_sha: SHA } })
    assert.equal(await run(failing.env, { log: failing.log, fetchImpl: fakeFetch({}).impl }), 1)
  })
})
