/**
 * A fake fetch that routes GraphQL by query text and REST by method + path.
 *
 * @param {object} routes
 * @param {(variables: Record<string, unknown>) => unknown} [routes.mergeable]
 * @param {(variables: Record<string, unknown>) => unknown} [routes.threads]
 * @param {(variables: Record<string, unknown>) => unknown} [routes.comments]
 * @param {Record<string, (body: unknown) => unknown>} [routes.rest] keyed by "METHOD /path"
 */
export function fakeFetch(routes) {
  /** @type {Array<{ url: string, init: RequestInit }>} */
  const calls = []
  const impl = async (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
    calls.push({ url, init })
    if (url.endsWith('/graphql')) {
      const { query, variables } = JSON.parse(String(init.body))
      const route = query.includes('mergeStateStatus')
        ? routes.mergeable
        : query.includes('reviewThreads')
          ? routes.threads
          : routes.comments
      return respond(route ? route(variables) : { status: 500, text: 'no route' })
    }
    const path = url.replace(/^https?:\/\/[^/]+/, '')
    const key = `${init.method} ${path}`
    const handler =
      routes.rest?.[key] ??
      (/^GET \/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/pulls$/.test(key)
        ? () => []
        : /^GET \/repos\/[^/]+\/[^/]+\/commits\/[^/]+\/status(?:\?.*)?$/.test(key)
          ? () => ({ state: 'pending', statuses: [], total_count: 0 })
          : undefined)
    if (!handler) return respond({ status: 404, text: `no route ${key}` })
    return respond(handler(init.body ? JSON.parse(String(init.body)) : undefined))
  }
  return { impl, calls }
}

/**
 * @param {unknown} value either `{ status, text }` for an HTTP error or a JSON body
 */
function respond(value) {
  if (value && typeof value === 'object' && 'status' in value && 'text' in value) {
    const { status, text } = /** @type {{ status: number, text: string }} */ (value)
    return { ok: false, status, text: async () => text, json: async () => ({}) }
  }
  return { ok: true, status: 200, text: async () => JSON.stringify(value), json: async () => value }
}

export const noSleep = async () => {}

/**
 * @param {{ mergeable?: string, mergeStateStatus?: string }} pr
 */
export function mergeableBody(pr) {
  return { data: { repository: { pullRequest: { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', ...pr } } } }
}

/**
 * @param {object} input
 * @param {unknown[]} [input.threads]
 * @param {string} [input.author]
 * @param {boolean} [input.isDraft]
 * @param {string} [input.baseRefName]
 * @param {{ hasNextPage: boolean, endCursor: string | null }} [input.pageInfo]
 */
export function threadsBody({ threads = [], author = 'alice', isDraft = false, baseRefName = 'develop', pageInfo }) {
  return {
    data: {
      repository: {
        pullRequest: {
          isDraft,
          baseRefName,
          author: { login: author },
          reviewThreads: { pageInfo: pageInfo ?? { hasNextPage: false, endCursor: null }, nodes: threads },
        },
      },
    },
  }
}

/**
 * @param {object} input
 * @param {string[]} input.authors comment authors in order
 * @param {boolean} [input.isResolved]
 * @param {string} [input.body]
 */
export function thread({ authors, isResolved = false, body = 'please fix' }) {
  return {
    id: 'T1',
    isResolved,
    isOutdated: false,
    path: 'src/a.ts',
    line: 3,
    comments: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: authors.map((login, index) => ({
        isMinimized: false,
        body,
        url: `https://github.com/o/r/pull/1#c${index}`,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
        author: { login },
      })),
    },
  }
}
