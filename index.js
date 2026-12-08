/**
 * @local/dsh-mysql — give the model a read-only window into one local MySQL
 * database, chosen per conversation.
 *
 * Why it exists: without this plugin every "look at the data" request costs a
 * round of throwaway scripts and the credentials end up in the transcript. The
 * plugin keeps the connection in the Host, binds one database per Session, and
 * registers tools that answer schema and query questions directly.
 *
 * Pieces:
 * - `Config` (Schemastery) is the durable connection record. It lands in the
 *   user's profile patch layer, so the Plugins page renders it as a form and
 *   keeps the values across upgrades. `allowWrite` stays false: this build is
 *   read-only by design.
 * - A `mysql2` pool per database, opened lazily and closed with the plugin.
 * - A per-Session binding (`sessionId -> database`) in a JSON file under
 *   `~/.dsh/plugin-data/dsh-mysql/`, so a conversation keeps its database after
 *   a restart while two conversations never share one.
 * - A `mysql:binding` prompt section: the model is told which database the
 *   current step may read, on every step.
 * - Tools `mysql_databases`, `mysql_schema`, `mysql_query`,
 *   `mysql_use_database`, and the `/db` human command. Both faces call the same
 *   Host helpers.
 *
 * @module @local/dsh-mysql
 */

import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const require = createRequire(import.meta.url)

/** Cordis plugin name used by loader diagnostics. */
export const name = 'mysql-db'

/** Services this plugin reads. */
export const inject = ['tools', 'systemPrompt']

/** Schemas that never appear in a pickable database list. */
const SYSTEM_SCHEMAS = new Set(['information_schema', 'performance_schema', 'mysql', 'sys'])

/** Statements this read-only build accepts (checked after stripping comments). */
const READ_ONLY_START = /^(?:select|show|desc|describe|explain|with)\b/i

/** Absolute in-memory guard; a bigger result is refused with advice, not silently cut. */
const ABSOLUTE_ROW_CAP = 200000

/** Above this many rows the rendered answer points at a CSV file instead. */
const INLINE_ROW_LIMIT = 5000

/** Prompt-section order: late, after the shipped guidance sections. */
const SECTION_ORDER = 700

/** Directory holding this plugin's durable side data. */
function defaultStateFile() {
  return path.join(os.homedir(), '.dsh', 'plugin-data', 'dsh-mysql', 'bindings.json')
}

/**
 * Resolve one module from the places this deployment actually keeps it: the
 * plugin's own node_modules first, then the profile (a locally linked bundle
 * does not install its own dependencies), then the DSH installation for the
 * packages the host ships.
 */
function loadModule(specifier) {
  const candidates = [specifier]
  const profile = process.env.DSH_PROFILE_DIR
  if (profile !== undefined && profile !== '') candidates.push(path.join(profile, 'node_modules', specifier))
  const home = process.env.DSH_HOME
  const profileName = process.env.DSH_PROFILE
  if (home !== undefined && home !== '' && profileName !== undefined && profileName !== '') {
    candidates.push(path.join(home, 'profiles', profileName, 'node_modules', specifier))
  }
  const install = process.env.DSH_INSTALL_DIR
  if (install !== undefined && install !== '') {
    // DSH_INSTALL_DIR is .../node_modules/@deepseek-ai/dsh; shipped siblings sit beside it.
    if (specifier.startsWith('@deepseek-ai/')) {
      candidates.push(path.join(install, '..', specifier.slice('@deepseek-ai/'.length)))
      candidates.push(path.join(install, 'node_modules', specifier))
    }
  }
  for (const candidate of candidates) {
    try {
      return require(candidate)
    } catch {
      // try the next candidate
    }
  }
  // Last resort: the desktop app does not export the profile variables to the
  // Host process, so look for the package in any profile this machine keeps.
  try {
    const profilesRoot = path.join(os.homedir(), '.dsh', 'profiles')
    for (const entry of fs.readdirSync(profilesRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      try {
        return require(path.join(profilesRoot, entry.name, 'node_modules', specifier))
      } catch {
        // try the next profile
      }
    }
  } catch {
    // no profile directory to scan
  }
  throw new Error(`${specifier} is not installed; reinstall the bundle with its dependencies`)
}

/** `mysql2` with the promise API. */
function loadMysql() {
  try {
    const promise = loadModule('mysql2/promise')
    if (promise !== undefined && promise !== null && typeof promise.createPool === 'function') return promise
  } catch {
    // fall through to the callback entry below
  }
  const mod = loadModule('mysql2')
  if (mod !== undefined && mod !== null && mod.promise !== undefined && typeof mod.promise.createPool === 'function') {
    return mod.promise
  }
  throw new Error('mysql2 is installed but its promise API is unavailable; run `npm install mysql2` in the bundle directory')
}

/** Schemastery, used only for the config form. Absent is survivable. */
function loadSchema() {
  try {
    const mod = loadModule('@deepseek-ai/schemastery')
    return mod.default ?? mod
  } catch {
    return undefined
  }
}

const Schema = loadSchema()

/**
 * Connection record. Field names are part of the public contract: the profile
 * patch and this schema must agree.
 */
export const Config = Schema === undefined ? undefined : Schema.object({
  host: Schema.string()
    .default('127.0.0.1')
    .description('MySQL 主机地址（本机用 127.0.0.1）。'),
  port: Schema.natural()
    .min(1)
    .max(65535)
    .default(3306)
    .description('MySQL 端口。'),
  user: Schema.string()
    .default('root')
    .description('连接用户名。建议使用只有 SELECT 权限的只读账号。'),
  password: Schema.string()
    .role('secret')
    .default('')
    .description('连接密码，保存在本机 profile 的用户层，不会写进对话。'),
  defaultDatabase: Schema.string()
    .default('')
    .description('可选：没有手动选库的会话使用的默认库；留空则必须自己选。'),
  databases: Schema.array(Schema.string())
    .default([])
    .description('可选：允许访问的库白名单；留空表示除系统库外都可选。'),
  maxRows: Schema.natural()
    .min(0)
    .max(ABSOLUTE_ROW_CAP)
    .default(0)
    .description('单次查询返回的最大行数；0 表示不限制。超过 5000 行时完整结果会落成 CSV，模型读前 200 行与文件路径。'),
  queryTimeoutMs: Schema.natural()
    .min(1000)
    .max(600000)
    .default(15000)
    .description('单条查询的超时时间（毫秒）。'),
  allowWrite: Schema.boolean()
    .default(false)
    .description('保留字段。当前版本只读，打开也不会放开写操作。'),
  stateFile: Schema.string()
    .default('')
    .description('可选：会话绑定状态的存放路径；留空使用 ~/.dsh/plugin-data/dsh-mysql/bindings.json。'),
}).description('本地 MySQL 连接与会话级数据库绑定（只读）。')

/** Validated runtime settings. */
function resolveConfig(config) {
  const raw = config === null || typeof config !== 'object' ? {} : config
  const host = typeof raw.host === 'string' && raw.host.trim() !== '' ? raw.host.trim() : '127.0.0.1'
  const port = Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? raw.port : 3306
  const user = typeof raw.user === 'string' && raw.user.trim() !== '' ? raw.user.trim() : 'root'
  const password = typeof raw.password === 'string' ? raw.password : ''
  const defaultDatabase = typeof raw.defaultDatabase === 'string' ? raw.defaultDatabase.trim() : ''
  const databases = Array.isArray(raw.databases)
    ? raw.databases.filter(entry => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim())
    : []
  // 0 means "no limit"; the absolute guard only exists to refuse an
  // impossible result instead of exhausting memory.
  const maxRows = Number.isInteger(raw.maxRows) && raw.maxRows >= 0
    ? Math.min(raw.maxRows, ABSOLUTE_ROW_CAP)
    : 0
  const queryTimeoutMs = Number.isInteger(raw.queryTimeoutMs) && raw.queryTimeoutMs >= 1000
    ? Math.min(raw.queryTimeoutMs, 600000)
    : 15000
  const stateFile = typeof raw.stateFile === 'string' && raw.stateFile.trim() !== ''
    ? raw.stateFile.trim()
    : defaultStateFile()
  return {
    host,
    port,
    user,
    password,
    defaultDatabase,
    databases,
    maxRows,
    queryTimeoutMs,
    stateFile,
  }
}

/** One JSON value that is safe to put into a tool result. */
function toJsonValue(value) {
  if (value === null || value === undefined) return null
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return value
  if (kind === 'number') return Number.isFinite(value) ? value : String(value)
  if (kind === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (Buffer.isBuffer(value)) return value.toString('hex')
  if (Array.isArray(value)) return value.map(toJsonValue)
  if (kind === 'object') {
    const ctor = value.constructor === undefined ? '' : value.constructor.name
    if (ctor === 'Decimal' || ctor === 'Long' || ctor === 'BigNumber') return String(value)
    if (typeof value.toJSON === 'function') return toJsonValue(value.toJSON())
    const out = {}
    for (const [key, entry] of Object.entries(value)) out[key] = toJsonValue(entry)
    return out
  }
  return String(value)
}

/** SQL values are frequently strings (BIGINT/DECIMAL); coerce for display. */
function toInteger(value) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : 0
}

/** One cell as it appears in a rendered table. */
function renderCell(value) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'string') {
    const flat = value.replace(/\r?\n/g, '\\n').replace(/\|/g, '\\|')
    return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return renderCell(JSON.stringify(value))
}

/** A markdown table for the model to read directly. */
function renderTable(columns, rows) {
  if (columns.length === 0) return '（没有结果列）'
  const head = `| ${columns.map(column => String(column).replace(/\|/g, '\\|')).join(' | ')} |`
  const divider = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.map(row => `| ${row.map(renderCell).join(' | ')} |`)
  return [head, divider, ...body].join('\n')
}

/** Strip leading comments and a trailing semicolon; return the statement head. */
function statementHead(sql) {
  let text = sql.trim()
  for (;;) {
    if (text.startsWith('--') || text.startsWith('#')) {
      const newline = text.indexOf('\n')
      if (newline === -1) return ''
      text = text.slice(newline + 1).trim()
      continue
    }
    if (text.startsWith('/*')) {
      const end = text.indexOf('*/')
      if (end === -1) return ''
      text = text.slice(end + 2).trim()
      continue
    }
    return text
  }
}

/**
 * Page-script payload that lets the browser half identify itself to the Host
 * routes on runtimes where a web route carries no peer or auth policy
 * (DSH 0.2.2). Pure so it can be tested without a running page.
 * @param html the index document.
 * @param token the per-process bridge token.
 */
export function injectBridgeToken(html, token) {
  const payload = JSON.stringify({ token, plugin: '@local/dsh-mysql' })
  const script = `<script>window.__DSH_MYSQL_BRIDGE__=${payload};</script>`
  return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : `${html}${script}`
}

/** Durable per-Session database bindings. */class Bindings {
  constructor(file) {
    this.file = file
    this.entries = new Map()
    this.pending = Promise.resolve()
    this.load()
  }

  load() {
    try {
      const text = fs.readFileSync(this.file, 'utf8')
      const parsed = JSON.parse(text)
      if (parsed !== null && typeof parsed === 'object' && typeof parsed.sessions === 'object') {
        for (const [sessionId, record] of Object.entries(parsed.sessions)) {
          if (record !== null && typeof record === 'object' && typeof record.database === 'string') {
            this.entries.set(sessionId, {
              database: record.database,
              updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : 0,
            })
          }
        }
      }
    } catch {
      // Missing or unreadable state is an empty state, not a startup failure.
    }
  }

  get(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    return this.entries.get(sessionId)
  }

  set(sessionId, database) {
    this.entries.set(sessionId, { database, updatedAt: Date.now() })
    this.save()
  }

  clear(sessionId) {
    const existed = this.entries.delete(sessionId)
    if (existed) this.save()
    return existed
  }

  save() {
    const snapshot = { version: 1, sessions: Object.fromEntries(this.entries) }
    this.pending = this.pending.then(async () => {
      await fs.promises.mkdir(path.dirname(this.file), { recursive: true })
      const temporary = `${this.file}.tmp`
      await fs.promises.writeFile(temporary, JSON.stringify(snapshot, null, 2), 'utf8')
      await fs.promises.rename(temporary, this.file)
    }).catch(() => {
      // Persistence failure must not break a query; the next write retries.
    })
    return this.pending
  }
}

/**
 * Install the plugin.
 * @param ctx Cordis context of this plugin fiber.
 * @param config Raw row config from the profile patch.
 */
export function apply(ctx, config) {
  const settings = resolveConfig(config)
  const mysql = loadMysql()
  const bindings = new Bindings(settings.stateFile)
  const pools = new Map()
  const allowlist = new Set(settings.databases)

  // Bridges the Host and the browser half on runtimes whose web routes have no
  // peer/admission support (DSH 0.2.2): the token is injected into the page and
  // echoed by the picker, so a route still refuses anything that is not this
  // page. On newer runtimes `auth: 'required'` already admits only the owner
  // peer, and the token is a second, harmless check.
  const bridgeToken = randomUUID()

  /** Databases this deployment lets the model see. */
  const isAllowedDatabase = database => typeof database === 'string' && database !== ''
    && !SYSTEM_SCHEMAS.has(database.toLowerCase())
    && (allowlist.size === 0 || allowlist.has(database))

  /** Pool bound to one database (or to no database for control queries). */
  const poolFor = database => {
    const key = database === undefined ? '' : database
    const existing = pools.get(key)
    if (existing !== undefined) return existing
    const pool = mysql.createPool({
      host: settings.host,
      port: settings.port,
      user: settings.user,
      password: settings.password,
      ...database === undefined ? {} : { database },
      waitForConnections: true,
      connectionLimit: 4,
      maxIdle: 2,
      idleTimeout: 60000,
      enableKeepAlive: true,
      multipleStatements: false,
      charset: 'utf8mb4',
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: false,
    })
    pools.set(key, pool)
    return pool
  }

  ctx.effect(() => () => {
    for (const pool of pools.values()) pool.end().catch(() => {})
    pools.clear()
  }, 'mysql-db: close pools')

  /**
   * Run one statement on a read-only session.
   * @param database bound database, or undefined for control queries.
   * @param sql statement text.
   * @param cap maximum rows kept in memory.
   * @param values bound parameters.
   */
  async function run(database, sql, cap, values) {
    const started = Date.now()
    const pool = poolFor(database)
    let connection
    try {
      connection = await pool.getConnection()
    } catch (cause) {
      throw new Error(`连接 MySQL 失败（${settings.host}:${settings.port}）：${cause instanceof Error ? cause.message : String(cause)}`)
    }
    try {
      await connection.query('SET SESSION TRANSACTION READ ONLY')
      await connection.query(`SET SESSION max_execution_time = ${Math.trunc(settings.queryTimeoutMs)}`)
      const [rows, fields] = await connection.query({
        sql,
        ...values === undefined ? {} : { values },
        timeout: settings.queryTimeoutMs,
      })
      const elapsedMs = Date.now() - started
      if (Array.isArray(rows) && Array.isArray(fields)) {
        if (rows.length > ABSOLUTE_ROW_CAP) {
          throw new Error(`结果有 ${rows.length} 行，超过 ${ABSOLUTE_ROW_CAP} 行的内存保护上限；请改用聚合、LIMIT 或更精确的条件`)
        }
        const columns = fields.map(field => field.name)
        const kept = cap === 0 ? rows : rows.slice(0, cap)
        return {
          columns,
          rows: kept.map(row => columns.map(column => toJsonValue(row[column]))),
          rowCount: rows.length,
          truncated: rows.length > kept.length,
          elapsedMs,
        }
      }
      return {
        columns: [],
        rows: [],
        rowCount: 0,
        truncated: false,
        elapsedMs,
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`执行 SQL 失败：${message}`)
    } finally {
      connection.release()
    }
  }

  /** Databases on the instance, filtered to what this deployment allows. */
  async function listDatabases() {
    const result = await run(undefined, [
      'SELECT s.SCHEMA_NAME AS name,',
      '       COUNT(DISTINCT t.TABLE_NAME) AS tables,',
      '       COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) AS sizeBytes',
      'FROM information_schema.SCHEMATA s',
      'LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME',
      'GROUP BY s.SCHEMA_NAME',
      'ORDER BY s.SCHEMA_NAME',
    ].join(' '), 500)
    return result.rows
      .map(row => ({ name: String(row[0]), tables: toInteger(row[1]), sizeBytes: toInteger(row[2]) }))
      .filter(row => isAllowedDatabase(row.name))
  }

  /** Tables (and optionally one table's columns) of a database. */
  async function describeDatabase(database, table) {
    const tablesResult = await run(undefined, [
      'SELECT TABLE_NAME, COALESCE(TABLE_ROWS, 0), COALESCE(TABLE_COMMENT, \'\'), COALESCE(ENGINE, \'\')',
      'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME',
    ].join(' '), 1000, [database])
    const tables = tablesResult.rows.map(row => ({
      name: String(row[0]),
      approxRows: toInteger(row[1]),
      comment: String(row[2] ?? ''),
      engine: String(row[3] ?? ''),
    }))
    if (table === undefined) return { tables, columns: [] }
    const columnsResult = await run(undefined, [
      'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_KEY, COLUMN_DEFAULT, EXTRA, COLUMN_COMMENT',
      'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      'ORDER BY ORDINAL_POSITION',
    ].join(' '), 1000, [database, table])
    const columns = columnsResult.rows.map(row => ({
      name: String(row[0]),
      type: String(row[1]),
      nullable: row[2] === 'YES',
      key: String(row[3] ?? ''),
      default: row[4] === null || row[4] === undefined ? 'NULL' : String(row[4]),
      extra: String(row[5] ?? ''),
      comment: String(row[6] ?? ''),
    }))
    return { tables, columns }
  }

  /** The binding in force for a session, falling back to the configured default. */
  const boundDatabase = sessionId => {
    const record = sessionId === undefined ? undefined : bindings.get(sessionId)
    if (record !== undefined && isAllowedDatabase(record.database)) return record.database
    if (settings.defaultDatabase !== '' && isAllowedDatabase(settings.defaultDatabase)) return settings.defaultDatabase
    return undefined
  }

  const sessionIdOf = exec => {
    const session = exec === null || exec === undefined ? undefined : exec.agent?.session
    return session === null || session === undefined ? undefined : session.id
  }

  const systemSessionId = context => {
    const agent = context === null || context === undefined ? undefined : context.agent
    return agent === null || agent === undefined ? undefined : agent.session?.id
  }

  /** One CSV cell; strings keep their text, other JSON values are encoded. */
  const csvCell = (value) => {
    if (value === null || value === undefined) return ''
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }

  /**
   * Write a result too large to render into the Session workspace, so the model
   * can point the user at the full data instead of losing it.
   * @returns the absolute CSV path, or '' when no workspace is available.
   */
  async function spillCsv(exec, database, columns, rows) {
    try {
      const workingDirectory = ctx.get('workingDirectory')
      const agent = exec === null || exec === undefined ? undefined : exec.agent
      if (workingDirectory === undefined || agent === undefined) return ''
      const directory = await workingDirectory.ensure(agent, exec.signal)
      const target = path.join(directory, 'mysql-exports')
      await fs.promises.mkdir(target, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const file = path.join(target, `${database.replace(/[^\w.-]/g, '_')}-${stamp}.csv`)
      const lines = [columns.map(csvCell).join(',')]
      for (const row of rows) lines.push(row.map(csvCell).join(','))
      await fs.promises.writeFile(file, `\ufeff${lines.join('\r\n')}`, 'utf8')
      return file
    } catch (cause) {
      ctx.logger?.warn?.('mysql-db: failed to write CSV export: %o', cause)
      return ''
    }
  }

  // ---- Prompt -------------------------------------------------------------

  ctx.systemPrompt.section({
    name: 'mysql:binding',
    order: SECTION_ORDER,
    replacement: '',
    text: (context) => {
      const database = boundDatabase(systemSessionId(context))
      if (database === undefined) {
        return '本会话尚未绑定 MySQL 数据库。用户要查数据时，先调用 mysql_databases 看有哪些库，'
          + '再用 mysql_use_database 绑定（或请用户用 /db 选择）。绑定前 mysql_query 与 mysql_schema 不可用。'
      }
      return `本会话已绑定 MySQL 数据库 \`${database}\`（只读）。`
        + '先用 mysql_schema 查看表结构（可传 table），再用 mysql_query 执行单条只读 SQL'
        + '（SELECT/SHOW/DESC/EXPLAIN/WITH）。默认不限制返回行数；结果超过 5000 行时会写成工作区里的 CSV，'
        + '并给出文件路径供后续分析。'
    },
  })

  // ---- Tools --------------------------------------------------------------

  const objectSchema = (properties, required) => ({
    type: 'object',
    additionalProperties: false,
    properties,
    ...required === undefined ? {} : { required },
  })

  const boundLine = database => `数据库：${database === undefined ? '未绑定' : database}`

  ctx.tools.register({
    name: 'mysql_databases',
    description: 'List the MySQL databases this conversation may use, with table counts and approximate sizes. Call it before mysql_use_database when the user names no database.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: objectSchema({
        bound: { type: 'string' },
        databases: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              tables: { type: 'integer' },
              sizeBytes: { type: 'integer' },
            },
          },
        },
      }, ['bound', 'databases']),
      render: (_args, value) => {
        const lines = value.databases.map(entry => `- ${entry.name}（${entry.tables} 张表，约 ${Math.round(entry.sizeBytes / 1024)} KB）`)
        return [{
          type: 'text',
          text: [
            boundLine(value.bound === '' ? undefined : value.bound),
            value.databases.length === 0 ? '没有可用的数据库。' : `可选数据库：\n${lines.join('\n')}`,
          ].join('\n'),
        }]
      },
    },
    execute: async (_args, exec) => {
      const databases = await listDatabases()
      return { bound: boundDatabase(sessionIdOf(exec)) ?? '', databases }
    },
  })

  ctx.tools.register({
    name: 'mysql_use_database',
    description: 'Bind this conversation to one MySQL database. Call it when the user names the database to analyze; every later query in this conversation reads that database only.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['database'],
      properties: {
        database: { type: 'string', description: 'Exact database name.' },
      },
    },
    output: {
      schema: objectSchema({
        bound: { type: 'string' },
        previous: { type: 'string' },
      }, ['bound']),
      render: (_args, value) => [{ type: 'text', text: `本会话已绑定数据库 \`${value.bound}\`（只读）。` }],
    },
    execute: async (args, exec) => {
      const requested = typeof args.database === 'string' ? args.database.trim() : ''
      if (requested === '') throw new Error('database 不能为空')
      if (!isAllowedDatabase(requested)) {
        const available = (await listDatabases()).map(entry => entry.name)
        throw new Error(`库 \`${requested}\` 不在可用列表里。可用：${available.join('、') || '（无）'}`)
      }
      const sessionId = sessionIdOf(exec)
      if (sessionId === undefined) throw new Error('无法确定当前会话，不能绑定数据库')
      const previous = boundDatabase(sessionId) ?? ''
      bindings.set(sessionId, requested)
      return { bound: requested, previous }
    },
  })

  ctx.tools.register({
    name: 'mysql_schema',
    description: 'Show the schema of the bound database: table names, approximate row counts and comments; pass `table` to get that table\'s columns, keys and defaults. Use it before writing SQL.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        table: { type: 'string', description: 'Optional table name; omit to list tables only.' },
        database: { type: 'string', description: 'Optional database override; defaults to the conversation\'s bound database.' },
      },
    },
    output: {
      schema: objectSchema({
        database: { type: 'string' },
        table: { type: 'string' },
        tables: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              approxRows: { type: 'integer' },
              comment: { type: 'string' },
              engine: { type: 'string' },
            },
          },
        },
        columns: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            properties: {
              name: { type: 'string' },
              type: { type: 'string' },
              nullable: { type: 'boolean' },
              key: { type: 'string' },
              default: { type: 'string' },
              extra: { type: 'string' },
              comment: { type: 'string' },
            },
          },
        },
      }, ['database', 'table', 'tables', 'columns']),
      render: (_args, value) => {
        const lines = [boundLine(value.database)]
        if (value.table === '') {
          lines.push(value.tables.length === 0 ? '（没有表）' : `表（${value.tables.length}）：`)
          for (const table of value.tables) {
            lines.push(`- ${table.name}（约 ${table.approxRows} 行${table.comment === '' ? '' : `，${table.comment}`}）`)
          }
          lines.push('用 mysql_schema 并传 table 查看列定义。')
        } else {
          lines.push(`表 \`${value.table}\` 的列（${value.columns.length}）：`)
          for (const column of value.columns) {
            const notes = [
              column.nullable ? 'NULL' : 'NOT NULL',
              column.key,
              column.default === 'NULL' ? '' : `默认 ${column.default}`,
              column.extra,
              column.comment,
            ].filter(part => part !== '')
            lines.push(`- ${column.name}: ${column.type}（${notes.join('，')}）`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args, exec) => {
      const override = typeof args.database === 'string' && args.database.trim() !== '' ? args.database.trim() : undefined
      const database = override ?? boundDatabase(sessionIdOf(exec))
      if (database === undefined) throw new Error('本会话尚未绑定数据库，请先调用 mysql_use_database')
      if (!isAllowedDatabase(database)) throw new Error(`库 \`${database}\` 不可用`)
      const table = typeof args.table === 'string' && args.table.trim() !== '' ? args.table.trim() : undefined
      const described = await describeDatabase(database, table)
      if (table !== undefined && described.columns.length === 0
        && !described.tables.some(entry => entry.name === table)) {
        throw new Error(`表 \`${table}\` 在库 \`${database}\` 里不存在`)
      }
      return {
        database,
        table: table ?? '',
        tables: described.tables,
        columns: described.columns,
      }
    },
  })

  ctx.tools.register({
    name: 'mysql_query',
    description: 'Run one read-only SQL statement against the bound MySQL database and return the rows. Only SELECT, SHOW, DESC, DESCRIBE, EXPLAIN and WITH are accepted; multiple statements are rejected. Pass maxRows 0 for no row limit; above 5000 rows the complete result is written to a CSV file and only the first 200 rows are shown.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sql'],
      properties: {
        sql: { type: 'string', description: 'One read-only SQL statement, without a trailing semicolon.' },
        maxRows: { type: 'integer', description: 'Rows for this call; 0 means no limit. Defaults to the configured value (0 = unlimited).' },
        database: { type: 'string', description: 'Optional database override; defaults to the conversation\'s bound database.' },
      },
    },
    timeoutMs: settings.queryTimeoutMs + 5000,
    output: {
      schema: objectSchema({
        database: { type: 'string' },
        columns: { type: 'array', items: { type: 'string' } },
        rows: { type: 'array', items: { type: 'array' } },
        rowCount: { type: 'integer' },
        truncated: { type: 'boolean' },
        elapsedMs: { type: 'integer' },
        spillPath: { type: 'string' },
      }, ['database', 'columns', 'rows', 'rowCount', 'truncated', 'elapsedMs', 'spillPath']),
      render: (_args, value) => {
        const shown = value.spillPath === '' ? value.rows : value.rows.slice(0, 200)
        const header = `${boundLine(value.database)} · ${value.rowCount} 行 · ${value.elapsedMs}ms`
        const table = renderTable(value.columns, shown)
        let notes = ''
        if (value.spillPath !== '') {
          notes = `\n注意：共 ${value.rowCount} 行，这里只显示前 ${shown.length} 行；`
            + `完整结果已保存为 CSV：${value.spillPath}（可用文件工具读取或直接让我分析）。`
        } else if (value.truncated) {
          notes = `\n注意：结果已按行数上限截断，只返回前 ${value.rows.length} 行；把 maxRows 设为 0 可取消上限。`
        }
        return [{ type: 'text', text: `${header}\n${table}${notes}` }]
      },
    },
    execute: async (args, exec) => {
      const override = typeof args.database === 'string' && args.database.trim() !== '' ? args.database.trim() : undefined
      const database = override ?? boundDatabase(sessionIdOf(exec))
      if (database === undefined) throw new Error('本会话尚未绑定数据库，请先调用 mysql_use_database')
      if (!isAllowedDatabase(database)) throw new Error(`库 \`${database}\` 不可用`)
      const raw = typeof args.sql === 'string' ? args.sql.trim() : ''
      if (raw === '') throw new Error('sql 不能为空')
      const head = statementHead(raw)
      if (head === '') throw new Error('sql 只有注释，没有语句')
      if (!READ_ONLY_START.test(head)) {
        throw new Error('当前插件是只读模式，只接受 SELECT / SHOW / DESC / DESCRIBE / EXPLAIN / WITH 开头的单条语句。')
      }
      const sql = raw.replace(/;\s*$/, '')
      const requestedCap = Number.isInteger(args.maxRows) && args.maxRows >= 0 ? args.maxRows : settings.maxRows
      const cap = requestedCap === 0 ? 0 : Math.min(requestedCap, ABSOLUTE_ROW_CAP)
      const result = await run(database, sql, cap)
      const columns = result.columns.map(String)
      const spillPath = result.rows.length > INLINE_ROW_LIMIT
        ? await spillCsv(exec, database, columns, result.rows)
        : ''
      return {
        database,
        columns,
        rows: result.rows,
        rowCount: result.rowCount,
        truncated: result.truncated,
        elapsedMs: result.elapsedMs,
        spillPath,
      }
    },
  })

  // ---- Web routes for the composer picker --------------------------------

  ctx.inject(['webServer'], webCtx => {
    const reply = (res, status, body) => {
      res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
      })
      res.end(JSON.stringify(body))
    }
    const readBody = req => new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > 65536) {
          reject(new Error('request body too large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })
    const isOwner = peer => peer !== undefined && peer !== null
      && peer.principal !== undefined && peer.principal.kind === 'owner'
    // 0.2.3+ hands the handler an admitted peer; 0.2.2 hands it nothing, so the
    // injected bridge token is the only thing separating this page from any
    // other request that reaches the route.
    const authorized = (req, peer) => {
      if (peer !== undefined && peer !== null) return isOwner(peer)
      const header = req.headers === undefined ? undefined : req.headers['x-dsh-mysql-token']
      return typeof header === 'string' && header === bridgeToken
    }

    webCtx.effect(() => webCtx.webServer.tapIndex(html => injectBridgeToken(html, bridgeToken)), 'mysql-db: inject bridge token')

    // The desktop shell serves its own static index and applies the structured
    // injection table shipped in the Host ready payload, instead of the served
    // index taps; publish the same token as a global row so the composer picker
    // and the settings page can authenticate on that surface too.
    webCtx.effect(() => webCtx.on('webserver/index-inject', table => {
      if (table.some(row => row !== null && typeof row === 'object' && row.name === '__DSH_MYSQL_BRIDGE__')) return
      table.push({
        kind: 'global',
        name: '__DSH_MYSQL_BRIDGE__',
        value: { token: bridgeToken, plugin: '@local/dsh-mysql' },
      })
    }), 'mysql-db: publish the bridge token row')

    webCtx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-mysql/state',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!authorized(req, peer)) return reply(res, 403, { ok: false, error: 'forbidden' })
        const url = new URL(req.url ?? '/', 'http://localhost')
        const sessionId = url.searchParams.get('sessionId') ?? ''
        try {
          const databases = await listDatabases()
          return reply(res, 200, {
            ok: true,
            bound: boundDatabase(sessionId) ?? '',
            databases: databases.map(entry => ({ name: entry.name, tables: entry.tables })),
          })
        } catch (cause) {
          // A wrong password is a normal state for the picker: it shows the
          // message and still lets the user open the plugin config.
          return reply(res, 200, {
            ok: false,
            bound: boundDatabase(sessionId) ?? '',
            databases: [],
            error: cause instanceof Error ? cause.message : String(cause),
          })
        }
      },
    })

    webCtx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-mysql/config',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!authorized(req, peer)) return reply(res, 403, { ok: false, error: 'forbidden' })
        if (req.method === 'GET') {
          return reply(res, 200, {
            ok: true,
            host: settings.host,
            port: settings.port,
            user: settings.user,
            hasPassword: settings.password !== '',
            defaultDatabase: settings.defaultDatabase,
            maxRows: settings.maxRows,
            queryTimeoutMs: settings.queryTimeoutMs,
            supported: ctx.get('configEditor') !== undefined && ctx.fiber?.entry !== undefined,
          })
        }
        if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method not allowed' })

        const editor = ctx.get('configEditor')
        const entry = ctx.fiber?.entry
        if (editor === undefined || entry === undefined) {
          return reply(res, 503, { ok: false, error: '当前部署不能保存插件配置（没有 config editor）' })
        }
        let payload
        try {
          payload = JSON.parse(await readBody(req) || '{}')
        } catch {
          return reply(res, 400, { ok: false, error: '请求内容不是合法 JSON' })
        }
        const host = typeof payload.host === 'string' ? payload.host.trim() : ''
        const user = typeof payload.user === 'string' ? payload.user.trim() : ''
        const port = Number(payload.port)
        const maxRows = Number(payload.maxRows)
        const queryTimeoutMs = Number(payload.queryTimeoutMs)
        const defaultDatabase = typeof payload.defaultDatabase === 'string' ? payload.defaultDatabase.trim() : ''
        const passwordMode = payload.passwordMode === 'set' || payload.passwordMode === 'clear' ? payload.passwordMode : 'keep'
        const password = typeof payload.password === 'string' ? payload.password : ''
        if (host === '') return reply(res, 400, { ok: false, error: '主机地址不能为空' })
        if (user === '') return reply(res, 400, { ok: false, error: '用户名不能为空' })
        if (!Number.isInteger(port) || port < 1 || port > 65535) return reply(res, 400, { ok: false, error: '端口必须是 1-65535 的整数' })
        if (!Number.isInteger(maxRows) || maxRows < 0 || maxRows > ABSOLUTE_ROW_CAP) {
          return reply(res, 400, { ok: false, error: `行数上限必须是 0-${ABSOLUTE_ROW_CAP} 的整数（0 表示不限制）` })
        }
        if (!Number.isInteger(queryTimeoutMs) || queryTimeoutMs < 1000 || queryTimeoutMs > 600000) {
          return reply(res, 400, { ok: false, error: '超时必须是 1000-600000 的整数毫秒' })
        }
        if (passwordMode === 'set' && password === '') return reply(res, 400, { ok: false, error: '密码不能为空；不想改就保持原样' })

        // The reply goes out before the write: saving an ordinary field
        // restarts the plugin, and a restart must not hide the answer.
        reply(res, 200, { ok: true, restarting: true })
        try {
          await editor.edit(entry, current => {
            const next = {
              ...current,
              host,
              port,
              user,
              defaultDatabase,
              maxRows,
              queryTimeoutMs,
            }
            if (passwordMode === 'set') next.password = password
            if (passwordMode === 'clear') next.password = ''
            return next
          })
        } catch (cause) {
          ctx.logger?.warn?.('mysql-db: failed to save connection config: %o', cause)
        }
      },
    })

    webCtx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-mysql/bind',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!authorized(req, peer)) return reply(res, 403, { ok: false, error: 'forbidden' })
        try {
          const raw = await readBody(req)
          const payload = raw === '' ? {} : JSON.parse(raw)
          const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
          const database = typeof payload.database === 'string' ? payload.database.trim() : ''
          if (sessionId === '') return reply(res, 400, { ok: false, error: 'sessionId 不能为空' })
          if (database === '') {
            bindings.clear(sessionId)
            return reply(res, 200, { ok: true, bound: '' })
          }
          if (!isAllowedDatabase(database)) {
            return reply(res, 200, { ok: false, error: `库 \`${database}\` 不在可用列表里` })
          }
          bindings.set(sessionId, database)
          return reply(res, 200, { ok: true, bound: database })
        } catch (cause) {
          return reply(res, 400, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
        }
      },
    })
  })


  ctx.inject(['commands'], commandCtx => commandCtx.commands.register({
    definitionId: '@local/dsh-mysql',
    name: 'db',
    description: '选择或查看本会话的 MySQL 数据库（/db、/db list、/db 库名、/db off）',
    input: { hint: '[list|status|off|库名]' },
    handler: async ({ agent, rawInput }) => {
      const sessionId = agent === null || agent === undefined ? undefined : agent.session?.id
      const text = typeof rawInput === 'string' ? rawInput.trim() : ''
      try {
        if (text === '' || text === 'status') {
          const current = boundDatabase(sessionId)
          return {
            kind: 'success',
            text: current === undefined
              ? '本会话尚未绑定数据库。用 /db list 看有哪些库，用 /db <库名> 绑定。'
              : `本会话已绑定数据库 \`${current}\`（只读）。用 /db off 解绑。`,
          }
        }
        if (text === 'list') {
          const databases = await listDatabases()
          if (databases.length === 0) return { kind: 'success', text: '没有可用的数据库。' }
          const lines = databases.map(entry => `- ${entry.name}（${entry.tables} 张表）`)
          return { kind: 'success', text: `可选数据库：\n${lines.join('\n')}\n用 /db <库名> 绑定。` }
        }
        if (text === 'off' || text === 'none') {
          if (sessionId === undefined) return { kind: 'error', text: '无法确定当前会话。' }
          const existed = bindings.clear(sessionId)
          return { kind: 'success', text: existed ? '已解绑本会话的数据库。' : '本会话本来就没有绑定数据库。' }
        }
        if (sessionId === undefined) return { kind: 'error', text: '无法确定当前会话。' }
        if (!isAllowedDatabase(text)) {
          const databases = await listDatabases()
          return {
            kind: 'error',
            text: `库 \`${text}\` 不在可用列表里。可用：${databases.map(entry => entry.name).join('、') || '（无）'}`,
          }
        }
        const previous = boundDatabase(sessionId)
        bindings.set(sessionId, text)
        return {
          kind: 'success',
          text: previous === undefined
            ? `已绑定数据库 \`${text}\`（只读）。直接问数据即可。`
            : `已从 \`${previous}\` 切换到 \`${text}\`（只读）。`,
        }
      } catch (cause) {
        return { kind: 'error', text: cause instanceof Error ? cause.message : String(cause) }
      }
    },
  }))
}
