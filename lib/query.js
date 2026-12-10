/**
 * Row collection for one mysql2 query.
 *
 * The driver's promise API buffers the whole result set before `execute` can
 * inspect it, so a guard that looks at `rows.length` afterwards cannot prevent
 * an out-of-memory crash. This collector listens to the query events and keeps
 * at most `cap` (or the absolute guard) rows; the caller can destroy the
 * connection to stop the transfer.
 */

export class QueryAbortedError extends Error {
  constructor() {
    super('查询已取消（用户中止）')
    this.name = 'QueryAbortedError'
    this.code = 'QUERY_ABORTED'
  }
}

export class QueryLimitError extends Error {
  constructor(limit) {
    super(`结果超过 ${limit} 行的内存保护上限；请改用聚合、LIMIT 或更精确的条件`)
    this.name = 'QueryLimitError'
    this.code = 'QUERY_ROW_LIMIT'
    this.limit = limit
  }
}

/**
 * Collect events from a mysql2 `query()` emitter.
 * @param {import('node:events').EventEmitter} query query emitter (`fields`, `result`, `error`, `end`)
 * @param {object} options
 * @param {number} options.cap rows to keep; 0 means up to the absolute guard
 * @param {number} options.absoluteCap memory guard applied when cap is 0
 * @param {AbortSignal} [options.signal]
 * @param {() => void} [options.onAbort] called once when the transfer must stop
 */
export function collectRows(query, options) {
  const cap = Number.isInteger(options.cap) && options.cap > 0 ? options.cap : 0
  const absoluteCap = Number.isInteger(options.absoluteCap) && options.absoluteCap > 0
    ? options.absoluteCap
    : 0
  const storeLimit = cap > 0 ? (absoluteCap > 0 ? Math.min(cap, absoluteCap) : cap) : absoluteCap
  const signal = options.signal
  return new Promise((resolve, reject) => {
    const rows = []
    let fields
    let total = 0
    let settled = false
    let abortListener

    const cleanup = () => {
      if (abortListener !== undefined && signal !== undefined) {
        signal.removeEventListener('abort', abortListener)
        abortListener = undefined
      }
    }
    const stop = () => {
      if (typeof options.onAbort === 'function') {
        try {
          options.onAbort()
        } catch {
          // stopping is best effort
        }
      }
    }
    const finish = (error, value) => {
      if (settled) return
      settled = true
      cleanup()
      if (error !== null) reject(error)
      else resolve(value)
    }

    if (signal !== undefined) {
      abortListener = () => {
        finish(new QueryAbortedError())
        stop()
      }
      if (signal.aborted) {
        abortListener()
        return
      }
      signal.addEventListener('abort', abortListener, { once: true })
    }

    query.on('fields', (value) => {
      fields = value
    })
    query.on('result', (row) => {
      if (settled) return
      total += 1
      if (rows.length < storeLimit) rows.push(row)
      if (cap === 0 && absoluteCap > 0 && total > absoluteCap) {
        finish(new QueryLimitError(absoluteCap))
        stop()
      }
    })
    query.on('error', (error) => {
      finish(error)
    })
    query.on('end', () => {
      finish(null, {
        fields: fields ?? [],
        rows,
        rowCount: total,
        truncated: total > rows.length,
      })
    })
  })
}
