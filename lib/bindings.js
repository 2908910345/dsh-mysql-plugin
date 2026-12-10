import fs from 'node:fs'
import path from 'node:path'

/** Old bindings are pruned so the sidecar file does not grow forever. */
const MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000
/** Hard cap on remembered sessions. */
const MAX_ENTRIES = 500

/**
 * Durable per-Session database bindings, stored as one JSON file.
 *
 * Writes are serialized through `pending`; a failed write is logged and does
 * not break a query, because the in-memory map still answers this run.
 */
export class Bindings {
  constructor(file, logger) {
    this.file = file
    this.logger = logger
    this.entries = new Map()
    this.pending = Promise.resolve()
    this.load()
  }

  load() {
    let pruned = false
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      const sessions = parsed !== null && typeof parsed === 'object' ? parsed.sessions : undefined
      if (sessions !== null && typeof sessions === 'object') {
        for (const [sessionId, record] of Object.entries(sessions)) {
          if (record === null || typeof record !== 'object' || typeof record.database !== 'string') continue
          const updatedAt = typeof record.updatedAt === 'number' ? record.updatedAt : 0
          if (updatedAt > 0 && Date.now() - updatedAt > MAX_AGE_MS) {
            pruned = true
            continue
          }
          this.entries.set(sessionId, { database: record.database, updatedAt })
        }
      }
      if (this.entries.size > MAX_ENTRIES) {
        const newest = [...this.entries.entries()]
          .sort((left, right) => right[1].updatedAt - left[1].updatedAt)
          .slice(0, MAX_ENTRIES)
        this.entries = new Map(newest)
        pruned = true
      }
    } catch {
      // Missing or unreadable state is an empty state, not a startup failure.
    }
    if (pruned) this.save()
  }

  get(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return this.entries.get(sessionId)
  }

  async set(sessionId, database) {
    this.entries.set(sessionId, { database, updatedAt: Date.now() })
    await this.save()
  }

  async clear(sessionId) {
    const existed = this.entries.delete(sessionId)
    if (existed) await this.save()
    return existed
  }

  save() {
    const snapshot = { version: 1, sessions: Object.fromEntries(this.entries) }
    this.pending = this.pending
      .then(async () => {
        await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
        const temporary = `${this.file}.tmp`
        await fs.promises.writeFile(temporary, JSON.stringify(snapshot, null, 2), 'utf8')
        await fs.promises.rename(temporary, this.file)
      })
      .catch((error) => {
        const message = error instanceof Error ? error.message : String(error)
        this.logger?.warn?.('mysql-db: 保存会话绑定失败：%s', message)
      })
    return this.pending
  }
}
