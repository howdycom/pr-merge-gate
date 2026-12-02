import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { evaluateMergeability, pollPrMergeability } from '../src/mergeable.mjs'
import {
  evaluateReviewThread,
  evaluateReviewThreads,
  fetchReviewThreads,
  latestVisibleComment,
  neutralize,
} from '../src/review-threads.mjs'
import { fakeFetch, mergeableBody, noSleep, thread, threadsBody } from './helpers.mjs'

const base = { owner: 'o', repo: 'r', prNumber: 1, token: 't' }

describe('evaluateMergeability', () => {
  it('treats CONFLICTING and DIRTY as conflicts', () => {
    assert.equal(evaluateMergeability({ mergeable: 'CONFLICTING' }).status, 'conflict')
    assert.equal(evaluateMergeability({ mergeable: 'MERGEABLE', mergeStateStatus: 'dirty' }).status, 'conflict')
    assert.equal(evaluateMergeability({ mergeable: false }).status, 'conflict')
  })

  it('treats UNKNOWN, null and odd types as still computing', () => {
    assert.equal(evaluateMergeability({ mergeable: 'UNKNOWN' }).status, 'unknown')
    assert.equal(evaluateMergeability({ mergeable: null }).status, 'unknown')
    assert.equal(evaluateMergeability({ mergeable: 42 }).status, 'unknown')
  })

  it('proceeds on MERGEABLE, lowercase values and unrecognized strings', () => {
    assert.equal(evaluateMergeability({ mergeable: true, mergeStateStatus: '' }).status, 'proceed')
    assert.match(evaluateMergeability({ mergeable: 'MERGEABLE' }).reason, /n\/a/)
    assert.equal(evaluateMergeability({ mergeable: 'mergeable', mergeStateStatus: 'BLOCKED' }).status, 'proceed')
    assert.equal(evaluateMergeability({ mergeable: 'conflicting' }).status, 'conflict')
    assert.match(evaluateMergeability({ mergeable: 'weird' }).reason, /Unrecognized/)
  })
})

describe('pollPrMergeability', () => {
  it('requires its arguments', async () => {
    await assert.rejects(pollPrMergeability({ ...base, token: '' }), /required/)
  })

  it('polls until GitHub returns a definitive answer', async () => {
    const answers = ['UNKNOWN', 'MERGEABLE']
    const { impl } = fakeFetch({ mergeable: () => mergeableBody({ mergeable: answers.shift() }) })
    const outcome = await pollPrMergeability({ ...base, fetchImpl: impl, sleepImpl: noSleep })
    assert.equal(outcome.status, 'proceed')
  })

  it('gives up as unknown after maxAttempts', async () => {
    const { impl, calls } = fakeFetch({ mergeable: () => mergeableBody({ mergeable: 'UNKNOWN' }) })
    const outcome = await pollPrMergeability({ ...base, maxAttempts: 3, fetchImpl: impl, sleepImpl: noSleep })
    assert.equal(outcome.status, 'unknown')
    assert.equal(calls.length, 3)
  })

  it('uses the default sleep between attempts', async () => {
    const answers = ['UNKNOWN', 'CONFLICTING']
    const { impl } = fakeFetch({ mergeable: () => mergeableBody({ mergeable: answers.shift() }) })
    const outcome = await pollPrMergeability({ ...base, delayMs: 0, fetchImpl: impl })
    assert.equal(outcome.status, 'conflict')
  })

  it('throws on HTTP errors, GraphQL errors and a missing pull request', async () => {
    for (const reply of [
      { status: 502, text: 'bad gateway' },
      { errors: [{ message: 'nope' }] },
      { data: { repository: { pullRequest: null } } },
    ]) {
      const { impl } = fakeFetch({ mergeable: () => reply })
      await assert.rejects(pollPrMergeability({ ...base, fetchImpl: impl, sleepImpl: noSleep }))
    }
  })
})

describe('evaluateReviewThread', () => {
  it('clears resolved, empty and author-answered threads', () => {
    assert.equal(evaluateReviewThread({ thread: thread({ authors: ['bob'], isResolved: true }), prAuthor: 'alice' }).reason, 'resolved')
    assert.equal(evaluateReviewThread({ thread: { comments: { nodes: [] } }, prAuthor: 'alice' }).reason, 'empty')
    assert.equal(evaluateReviewThread({ thread: thread({ authors: ['bob', 'Alice'] }), prAuthor: 'alice' }).reason, 'author-responded')
  })

  it('blocks when a reviewer spoke last, or in resolve-only mode', () => {
    assert.equal(evaluateReviewThread({ thread: thread({ authors: ['alice', 'bob'] }), prAuthor: 'alice' }).addressed, false)
    const result = evaluateReviewThread({ thread: thread({ authors: ['bob', 'alice'] }), prAuthor: 'alice', mode: 'resolve-only' })
    assert.equal(result.addressed, false)
  })

  it('optionally ignores outdated threads', () => {
    const outdated = { ...thread({ authors: ['bob'] }), isOutdated: true }
    assert.equal(evaluateReviewThread({ thread: outdated, prAuthor: 'alice', ignoreOutdated: true }).reason, 'outdated')
  })

  it('tolerates missing fields', () => {
    const result = evaluateReviewThread({
      thread: { comments: { nodes: [{ author: null, createdAt: 'not a date' }] } },
      prAuthor: 'alice',
    })
    assert.deepEqual([result.path, result.line, result.url, result.excerpt], ['(pull request)', null, '', ''])
    assert.equal(evaluateReviewThread({ thread: undefined, prAuthor: 'a' }).reason, 'empty')
  })
})

describe('latestVisibleComment', () => {
  it('ignores minimized comments and sorts by createdAt', () => {
    const latest = latestVisibleComment([
      { body: 'new', createdAt: '2026-01-02T00:00:00Z' },
      { body: 'old', createdAt: '2026-01-01T00:00:00Z' },
      { body: 'hidden', createdAt: '2026-01-03T00:00:00Z', isMinimized: true },
      { body: 'no date' },
    ])
    assert.equal(latest?.body, 'new')
    assert.equal(latestVisibleComment(null), null)
  })
})

describe('evaluateReviewThreads', () => {
  it('skips drafts and skipped base branches', () => {
    assert.equal(evaluateReviewThreads({ prAuthor: 'a', isDraft: true, threads: [] }).status, 'skipped')
    assert.equal(evaluateReviewThreads({ prAuthor: 'a', baseRef: 'main', skipBaseRefs: ['main'], threads: [] }).status, 'skipped')
  })

  it('checks drafts when asked to', () => {
    assert.equal(evaluateReviewThreads({ prAuthor: 'a', isDraft: true, includeDraft: true, threads: null }).status, 'proceed')
  })

  it('proceeds when every thread is addressed', () => {
    const outcome = evaluateReviewThreads({ prAuthor: 'alice', threads: [thread({ authors: ['bob', 'alice'] })] })
    assert.equal(outcome.status, 'proceed')
  })

  it('reports blocking threads with the right advice for each mode', () => {
    const threads = [thread({ authors: ['bob'] })]
    assert.match(evaluateReviewThreads({ prAuthor: 'alice', threads }).reason, /Reply to each thread/)
    assert.match(evaluateReviewThreads({ prAuthor: 'alice', threads, mode: 'resolve-only' }).reason, /Mark each thread resolved/)
  })
})

describe('neutralize and excerpts', () => {
  it('breaks workflow commands and control characters', () => {
    assert.equal(neutralize('::error::x\u0007'), ': :error: :x ')
  })

  it('truncates and neutralizes long comment bodies', () => {
    const result = evaluateReviewThread({ thread: thread({ authors: ['bob'], body: `::set-env::${'x'.repeat(200)}` }), prAuthor: 'a' })
    assert.equal(result.excerpt.length, 120)
    assert.ok(!result.excerpt.includes('::'))
  })
})

describe('fetchReviewThreads', () => {
  it('requires its arguments', async () => {
    await assert.rejects(fetchReviewThreads({ ...base, owner: '' }), /required/)
  })

  it('follows thread and comment pagination', async () => {
    const paged = thread({ authors: ['bob'] })
    paged.comments.pageInfo = { hasNextPage: true, endCursor: 'c1' }
    const pages = [
      threadsBody({ threads: [paged], pageInfo: { hasNextPage: true, endCursor: 'p1' } }),
      threadsBody({ threads: [{ ...thread({ authors: ['bob'] }), id: 'T2' }], author: undefined }),
    ]
    const { impl } = fakeFetch({
      threads: () => pages.shift(),
      comments: () => ({
        data: {
          node: {
            comments: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ body: 'reply', createdAt: '2027-01-01T00:00:00Z', author: { login: 'alice' } }],
            },
          },
        },
      }),
    })
    const result = await fetchReviewThreads({ ...base, fetchImpl: impl })
    assert.equal(result.threads.length, 2)
    assert.equal(result.threads[0].comments.nodes.length, 2)
    assert.equal(result.prAuthor, 'alice')
  })

  it('stops comment pagination without a cursor and tolerates an empty page', async () => {
    const noCursor = thread({ authors: ['bob'] })
    noCursor.comments.pageInfo = { hasNextPage: true, endCursor: null }
    const emptyPage = { ...thread({ authors: ['bob'] }), id: 'T3' }
    emptyPage.comments.pageInfo = { hasNextPage: true, endCursor: 'c' }
    const { impl } = fakeFetch({
      threads: () => threadsBody({ threads: [noCursor, emptyPage, { id: 'T4' }] }),
      comments: () => ({ data: { node: null } }),
    })
    const result = await fetchReviewThreads({ ...base, fetchImpl: impl })
    assert.equal(result.threads.length, 3)
  })

  it('refuses to fail open when pagination caps are hit', async () => {
    const { impl } = fakeFetch({
      threads: () => threadsBody({ threads: [], pageInfo: { hasNextPage: true, endCursor: 'x' } }),
    })
    await assert.rejects(fetchReviewThreads({ ...base, fetchImpl: impl, maxThreadPages: 2 }), /pagination exceeded/)

    const paged = thread({ authors: ['bob'] })
    paged.comments.pageInfo = { hasNextPage: true, endCursor: 'c' }
    const { impl: commentImpl } = fakeFetch({
      threads: () => threadsBody({ threads: [paged] }),
      comments: () => ({ data: { node: { comments: { pageInfo: { hasNextPage: true, endCursor: 'c' }, nodes: [] } } } }),
    })
    await assert.rejects(fetchReviewThreads({ ...base, fetchImpl: commentImpl, maxCommentPages: 2 }), /pagination exceeded/)
  })

  it('needs a thread id to paginate comments', async () => {
    const paged = thread({ authors: ['bob'] })
    paged.comments.pageInfo = { hasNextPage: true, endCursor: 'c' }
    delete paged.id
    const { impl } = fakeFetch({ threads: () => threadsBody({ threads: [paged] }) })
    await assert.rejects(fetchReviewThreads({ ...base, fetchImpl: impl }), /missing an id/)
  })

  it('throws on HTTP errors, GraphQL errors and a missing pull request', async () => {
    for (const reply of [
      { status: 401, text: 'bad creds' },
      { errors: [{ message: 'nope' }] },
      { data: { repository: null } },
    ]) {
      const { impl } = fakeFetch({ threads: () => reply })
      await assert.rejects(fetchReviewThreads({ ...base, fetchImpl: impl }))
    }
  })

  it('tolerates a pull request with no threads connection', async () => {
    const { impl } = fakeFetch({
      threads: () => ({ data: { repository: { pullRequest: { isDraft: true, baseRefName: 7 } } } }),
    })
    const result = await fetchReviewThreads({ ...base, fetchImpl: impl })
    assert.deepEqual(result, { prAuthor: '', isDraft: true, baseRef: '', threads: [] })
  })
})
