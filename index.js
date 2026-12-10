/**
 * dsh-mysql-plugin — give the model a read-only window into one local MySQL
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
 *   keeps the values across upgrades.
 * - A `mysql2` pool per database, opened lazily and closed with the plugin.
 *   Connections are created read-only and with a fixed `max_execution_time`, so
 *   a reused connection never needs the two setup statements again.
 * - A per-Session binding (`sessionId -> database`) in a JSON file under
 *   `~/.dsh/plugin-data/dsh-mysql/`, pruned by age, so a conversation keeps its
 *   database after a restart while two conversations never share one.
 * - A `mysql:binding` prompt section: the model is told which database the
 *   current step may read, on every step.
 * - Tools `mysql_databases`, `mysql_schema`, `mysql_ddl`, `mysql_profile`,
 *   `mysql_search`, `mysql_query`, `mysql_use_database`, and the `/db` human
 *   command. Both faces call the same Host helpers.
 *
 * @module dsh-mysql-plugin
 */

import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Bindings } from './lib/bindings.js'
import { collectRows, QueryAbortedError, QueryLimitError } from './lib/query.js'
import { buildXlsx } from './lib/xlsx.js'
import {
  clampInteger,
  csvCell,
  dangerousSqlReason,
  describeFailure,
  escapeIdentifier,
  formatBytes,
  likePattern,
  renderCell,
  renderTable,
  safeSegment,
  statementHead,
  toInteger,
  toJsonValue,
} from './lib/util.js'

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

/** Above this many rows the full result is written to a workspace file. */
const INLINE_ROW_LIMIT = 5000

/** Rows included in the tool result when the full result is exported. */
const PREVIEW_ROW_LIMIT = 200

/** Prompt-section order: late, after the shipped guidance sections. */
const SECTION_ORDER = 700

/** Export formats accepted by the query tool and the connection settings. */
const EXPORT_FORMATS = new Set(['csv', 'json', 'jsonl', 'xlsx'])

/** TCP connect timeout for a local database that is not running. */
const CONNECT_TIMEOUT_MS = 5000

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
    .description('单次查询最多保留的行数；0 表示不限制（仍有 20 万行内存保护）。超过 5000 行时完整结果落成工作区文件。'),
  queryTimeoutMs: Schema.natural()
    .min(1000)
    .max(600000)
    .default(15000)
    .description('单条查询的超时时间（毫秒）。'),
  exportFormat: Schema.string()
    .default('csv')
    .description('结果落文件时的格式：csv、json、jsonl 或 xlsx。'),
  stateFile: Schema.string()
    .default('')
    .description('可选：会话绑定状态的存放路径；留空使用 ~/.dsh/plugin-data/dsh-mysql/bindings.json。'),
}).description('本地 MySQL 连接与会话级数据库绑定（只读）。')

/**
 * Validated runtime settings. Exported for the unit tests.
 * @param {unknown} config raw row config.
 */
export function resolveConfig(config) {
  const raw = config === null || typeof config !== 'object' ? {} : config
  const host = typeof raw.host === 'string' && raw.host.trim() !== '' ? raw.host.trim() : '127.0.0.1'
  const port = Number.isInteger(raw.port) && raw.port > 0 && raw.port < 65536 ? raw.port : 3306
  const user = typeof raw.user === 'string' && raw.user.trim() !== '' ? raw.user.trim() : 'root'
  const password = typeof raw.password === 'string' ? raw.password : ''
  const defaultDatabase = typeof raw.defaultDatabase === 'string' ? raw.defaultDatabase.trim() : ''
  const databases = Array.isArray(raw.databases)
    ? [...new Set(raw.databases
      .filter(entry => typeof entry === 'string' && entry.trim() !== '')
      .map(entry => entry.trim()))]
    : []
  // 0 means "no limit"; the absolute guard only exists to refuse an
  // impossible result instead of exhausting memory.
  const maxRows = clampInteger(raw.maxRows, 0, ABSOLUTE_ROW_CAP, 0)
  const queryTimeoutMs = clampInteger(raw.queryTimeoutMs, 1000, 600000, 15000)
  const exportFormat = typeof raw.exportFormat === 'string' && EXPORT_FORMATS.has(raw.exportFormat.trim().toLowerCase())
    ? raw.exportFormat.trim().toLowerCase()
    : 'csv'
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
    exportFormat,
    stateFile,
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
  const payload = JSON.stringify({ token, plugin: 'dsh-mysql-plugin' })
  const script = `<script>window.__DSH_MYSQL_BRIDGE__=${payload};</script>`
  return html.includes('</body>') ? html.replace('</body>', `${script}</body>`) : `${html}${script}`
}

/** Yield the CSV lines for one result. */
function* csvLines(columns, rows) {
  yield `\ufeff${columns.map(csvCell).join(',')}\r\n`
  for (const row of rows) yield `${row.map(csvCell).join(',')}\r\n`
}

/** Yield the JSON array lines for one result. */
function* jsonArrayLines(columns, rows) {
  yield '[\r\n'
  for (let index = 0; index < rows.length; index += 1) {
    const entry = {}
    columns.forEach((column, columnIndex) => {
      entry[column] = rows[index][columnIndex] ?? null
    })
    const separator = index === 0 ? '' : ',\r\n'
    yield `${separator}${JSON.stringify(entry)}`
  }
  yield rows.length === 0 ? ']\r\n' : '\r\n]\r\n'
}

/** Yield one JSON object per line. */
function* jsonLines(columns, rows) {
  for (const row of rows) {
    const entry = {}
    columns.forEach((column, columnIndex) => {
      entry[column] = row[columnIndex] ?? null
    })
    yield `${JSON.stringify(entry)}\n`
  }
}

/** Write an iterable of strings with backpressure. */
async function writeLines(file, lines) {
  const stream = fs.createWriteStream(file, { encoding: 'utf8' })
  await new Promise((resolve, reject) => {
    stream.once('open', resolve)
    stream.once('error', reject)
  })
  const write = chunk => new Promise((resolve, reject) => {
    stream.write(chunk, error => (error ? reject(error) : resolve()))
  })
  try {
    let buffer = ''
    for (const line of lines) {
      buffer += line
      if (buffer.length >= 1 << 20) {
        await write(buffer)
        buffer = ''
      }
    }
    if (buffer !== '') await write(buffer)
    await new Promise((resolve, reject) => {
      stream.end(resolve)
      stream.once('error', reject)
    })
  } catch (error) {
    stream.destroy()
    throw error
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
  const bindings = new Bindings(settings.stateFile, ctx.logger)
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

  /** True when this mysql2 build does not expose pool connection events. */
  let needsPerQuerySetup = false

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
      ...(database === undefined ? {} : { database }),
      waitForConnections: true,
      connectionLimit: 4,
      maxIdle: 2,
      idleTimeout: 60000,
      enableKeepAlive: true,
      connectTimeout: CONNECT_TIMEOUT_MS,
      multipleStatements: false,
      charset: 'utf8mb4',
      supportBigNumbers: true,
      bigNumberStrings: true,
      // Keep DATETIME/TIMESTAMP as the server formats them. Converting to a
      // Date and then to ISO would shift local times into UTC.
      dateStrings: true,
    })
    // Every new connection is already read-only and bounded; recycled
    // connections keep the session values, so a query needs no setup round trip.
    // PromisePool may not re-emit pool events on every mysql2 version, so reach
    // the core pool when possible and fall back to per-query setup.
    const corePool = pool.pool ?? pool
    if (typeof corePool.on === 'function') {
      corePool.on('connection', (connection) => {
        connection.query('SET SESSION TRANSACTION READ ONLY', (error) => {
          if (error) ctx.logger?.warn?.('mysql-db: 设置只读事务失败：%s', error.message)
        })
        connection.query(`SET SESSION max_execution_time = ${Math.trunc(settings.queryTimeoutMs)}`, (error) => {
          if (error) ctx.logger?.warn?.('mysql-db: 设置查询超时失败：%s', error.message)
        })
      })
    } else {
      needsPerQuerySetup = true
    }
    pools.set(key, pool)
    return pool
  }

  ctx.effect(() => () => {
    for (const pool of pools.values()) pool.end().catch(() => {})
    pools.clear()
  }, 'mysql-db: close pools')

  /**
   * Run one statement on a read-only session and collect its rows.
   * @param database bound database, or undefined for control queries.
   * @param sql statement text.
   * @param cap maximum rows kept in memory (0 = the absolute guard).
   * @param {object} [options] `{ values, signal }`.
   */
  async function run(database, sql, cap, options = {}) {
    const started = Date.now()
    const { values, signal } = options
    if (signal?.aborted) throw new Error('查询已取消（用户中止）')
    const pool = poolFor(database)
    let connection
    try {
      connection = await pool.getConnection()
    } catch (cause) {
      throw new Error(describeFailure(`连接 MySQL 失败（${settings.host}:${settings.port}）：`, cause))
    }
    const core = connection.connection
    try {
      if (signal?.aborted) throw new Error('查询已取消（用户中止）')
      if (needsPerQuerySetup) {
        // Fallback for a mysql2 build without pool connection events.
        await connection.query('SET SESSION TRANSACTION READ ONLY')
        await connection.query(`SET SESSION max_execution_time = ${Math.trunc(settings.queryTimeoutMs)}`)
      }
      const query = core.query({
        sql,
        ...(values === undefined ? {} : { values }),
        rowsAsArray: true,
        timeout: settings.queryTimeoutMs,
      })
      const collected = await collectRows(query, {
        cap,
        absoluteCap: ABSOLUTE_ROW_CAP,
        signal,
        onAbort: () => {
          try {
            core.destroy()
          } catch {
            // the connection is already gone
          }
        },
      })
      return {
        columns: (collected.fields ?? []).map(field => field.name),
        rows: collected.rows.map(row => row.map(toJsonValue)),
        rowCount: collected.rowCount,
        truncated: collected.truncated,
        elapsedMs: Date.now() - started,
      }
    } catch (cause) {
      if (cause instanceof QueryAbortedError) throw new Error('查询已取消（用户中止）')
      if (cause instanceof QueryLimitError) throw new Error(cause.message)
      throw new Error(describeFailure('执行 SQL 失败：', cause))
    } finally {
      try {
        connection.release()
      } catch {
        // a destroyed connection cannot be released twice
      }
    }
  }

  /** Databases on the instance, filtered to what this deployment allows. */
  async function listDatabases(signal) {
    const result = await run(undefined, [
      'SELECT s.SCHEMA_NAME AS name,',
      '       COUNT(DISTINCT t.TABLE_NAME) AS tables,',
      '       COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) AS sizeBytes',
      'FROM information_schema.SCHEMATA s',
      'LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME',
      'GROUP BY s.SCHEMA_NAME',
      'ORDER BY s.SCHEMA_NAME',
    ].join(' '), 500, { signal })
    return result.rows
      .map(row => ({ name: String(row[0]), tables: toInteger(row[1]), sizeBytes: toInteger(row[2]) }))
      .filter(row => isAllowedDatabase(row.name))
  }

  /**
   * Tables of a database, or one table's columns when `table` is given. When a
   * table is named the table list is not read, so a single-table question costs
   * two small queries instead of the whole schema.
   */
  async function describeDatabase(database, table, signal) {
    const tableSql = [
      'SELECT TABLE_NAME, COALESCE(TABLE_ROWS, 0), COALESCE(TABLE_COMMENT, \'\'), COALESCE(ENGINE, \'\')',
      'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?',
      ...(table === undefined ? [] : ['AND TABLE_NAME = ?']),
      'ORDER BY TABLE_NAME',
    ].join(' ')
    const tableValues = table === undefined ? [database] : [database, table]
    const tablesResult = await run(undefined, tableSql, table === undefined ? 1000 : 1, { signal, values: tableValues })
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
    ].join(' '), 1000, { signal, values: [database, table] })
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

  /** CREATE TABLE text plus the indexes and foreign keys of one table. */
  async function describeDdl(database, table, signal) {
    const ddlResult = await run(
      undefined,
      `SHOW CREATE TABLE ${escapeIdentifier(database)}.${escapeIdentifier(table)}`,
      1,
      { signal },
    )
    const ddl = ddlResult.rows.length > 0 && ddlResult.rows[0].length > 1 ? String(ddlResult.rows[0][1]) : ''
    const indexResult = await run(undefined, [
      'SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, INDEX_TYPE',
      'FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      'ORDER BY INDEX_NAME, SEQ_IN_INDEX',
    ].join(' '), 500, { signal, values: [database, table] })
    const indexes = new Map()
    for (const row of indexResult.rows) {
      const name = String(row[0])
      let index = indexes.get(name)
      if (index === undefined) {
        index = { name, unique: toInteger(row[1]) === 0, type: String(row[4] ?? ''), columns: [] }
        indexes.set(name, index)
      }
      if (row[3] !== null && row[3] !== undefined) index.columns.push(String(row[3]))
    }
    const foreignResult = await run(undefined, [
      'SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME',
      'FROM information_schema.KEY_COLUMN_USAGE',
      'WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL',
      'ORDER BY CONSTRAINT_NAME, ORDINAL_POSITION',
    ].join(' '), 200, { signal, values: [database, table] })
    const foreignKeys = new Map()
    for (const row of foreignResult.rows) {
      const name = String(row[0])
      let key = foreignKeys.get(name)
      if (key === undefined) {
        key = {
          name,
          columns: [],
          referencedTable: `${String(row[2] ?? '')}.${String(row[3] ?? '')}`,
          referencedColumns: [],
        }
        foreignKeys.set(name, key)
      }
      key.columns.push(String(row[1]))
      key.referencedColumns.push(String(row[4]))
    }
    return { ddl, indexes: [...indexes.values()], foreignKeys: [...foreignKeys.values()] }
  }

  /** A per-column profile computed in one aggregate query over a sample. */
  async function profileTable(database, table, sample, signal) {
    const columnsResult = await run(undefined, [
      'SELECT COLUMN_NAME, COLUMN_TYPE, DATA_TYPE',
      'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
      'ORDER BY ORDINAL_POSITION',
    ].join(' '), 500, { signal, values: [database, table] })
    const columns = columnsResult.rows.map(row => ({
      name: String(row[0]),
      type: String(row[1]),
      dataType: String(row[2] ?? '').toLowerCase(),
    }))
    if (columns.length === 0) throw new Error(`表 \`${table}\` 在库 \`${database}\` 里不存在`)
    const metaResult = await run(undefined, [
      'SELECT COALESCE(TABLE_ROWS, 0), COALESCE(DATA_LENGTH, 0) + COALESCE(INDEX_LENGTH, 0)',
      'FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
    ].join(' '), 1, { signal, values: [database, table] })
    const metaRow = metaResult.rows[0] ?? []
    const skipped = new Set([
      'json', 'geometry', 'point', 'linestring', 'polygon', 'multipolygon', 'geometrycollection',
      'blob', 'tinyblob', 'mediumblob', 'longblob', 'binary', 'varbinary',
    ])
    const parts = ['COUNT(*) AS total']
    for (const [index, column] of columns.entries()) {
      const quoted = escapeIdentifier(column.name)
      parts.push(`SUM(CASE WHEN ${quoted} IS NULL THEN 1 ELSE 0 END) AS c${index}_nulls`)
      if (skipped.has(column.dataType)) {
        // BLOB/JSON/geometry cannot be MIN/MAXed meaningfully, but their text
        // representation still gives a useful distinct count.
        parts.push(`COUNT(DISTINCT CAST(${quoted} AS CHAR)) AS c${index}_distinct`)
        parts.push(`'' AS c${index}_min`, `'' AS c${index}_max`)
      } else {
        parts.push(`COUNT(DISTINCT ${quoted}) AS c${index}_distinct`)
        parts.push(`MIN(${quoted}) AS c${index}_min`, `MAX(${quoted}) AS c${index}_max`)
      }
    }
    const source = sample > 0
      ? `(SELECT * FROM ${escapeIdentifier(database)}.${escapeIdentifier(table)} LIMIT ${sample}) AS src`
      : `${escapeIdentifier(database)}.${escapeIdentifier(table)}`
    const result = await run(undefined, `SELECT ${parts.join(', ')} FROM ${source}`, 1, { signal })
    const row = result.rows[0] ?? []
    const total = toInteger(row[0])
    const stats = columns.map((column, index) => {
      const offset = 1 + index * 4
      const nulls = toInteger(row[offset])
      const distinct = toInteger(row[offset + 1])
      const minimum = row[offset + 2] === null || row[offset + 2] === undefined ? '' : String(row[offset + 2])
      const maximum = row[offset + 3] === null || row[offset + 3] === undefined ? '' : String(row[offset + 3])
      return {
        name: column.name,
        type: column.type,
        nulls,
        nullRatio: total === 0 ? 0 : Math.round((nulls / total) * 1000) / 1000,
        distinct,
        min: minimum,
        max: maximum,
      }
    })
    return {
      sampledRows: total,
      tableRows: toInteger(metaRow[0]),
      sizeBytes: toInteger(metaRow[1]),
      columns: stats,
    }
  }

  /** Table and column names/comments containing `term`. */
  async function searchSchema(term, database, limit, signal) {
    const pattern = likePattern(term)
    // Filter in SQL as well as in JS: a restricted allowlist must not spend the
    // 500-row budget on schemas the model cannot use.
    const filters = ["TABLE_SCHEMA NOT IN ('information_schema', 'performance_schema', 'mysql', 'sys')"]
    const filterValues = []
    if (database !== undefined) {
      filters.push('TABLE_SCHEMA = ?')
      filterValues.push(database)
    } else if (allowlist.size > 0) {
      filters.push(`TABLE_SCHEMA IN (${[...allowlist].map(() => '?').join(', ')})`)
      filterValues.push(...allowlist)
    }
    const where = `WHERE (TABLE_NAME LIKE ? ESCAPE '!' OR TABLE_COMMENT LIKE ? ESCAPE '!') AND ${filters.join(' AND ')}`
    const columnWhere = `WHERE (COLUMN_NAME LIKE ? ESCAPE '!' OR COLUMN_COMMENT LIKE ? ESCAPE '!') AND ${filters.join(' AND ')}`
    const tablesResult = await run(undefined, [
      'SELECT TABLE_SCHEMA, TABLE_NAME, COALESCE(TABLE_COMMENT, \'\')',
      'FROM information_schema.TABLES',
      where,
      'ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT 500',
    ].join(' '), 500, { signal, values: [pattern, pattern, ...filterValues] })
    const columnsResult = await run(undefined, [
      'SELECT TABLE_SCHEMA, TABLE_NAME, COLUMN_NAME, COLUMN_TYPE, COALESCE(COLUMN_COMMENT, \'\')',
      'FROM information_schema.COLUMNS',
      columnWhere,
      'ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT 500',
    ].join(' '), 500, { signal, values: [pattern, pattern, ...filterValues] })
    const matches = []
    for (const row of tablesResult.rows) {
      const schema = String(row[0])
      if (!isAllowedDatabase(schema) || (database !== undefined && schema !== database)) continue
      matches.push({ database: schema, table: String(row[1]), column: '', kind: 'table', type: '', comment: String(row[2] ?? '') })
    }
    for (const row of columnsResult.rows) {
      const schema = String(row[0])
      if (!isAllowedDatabase(schema) || (database !== undefined && schema !== database)) continue
      matches.push({
        database: schema,
        table: String(row[1]),
        column: String(row[2]),
        kind: 'column',
        type: String(row[3] ?? ''),
        comment: String(row[4] ?? ''),
      })
    }
    return matches.slice(0, limit)
  }

  /** The binding in force for a session, falling back to the configured default. */
  const boundDatabase = (sessionId) => {
    const record = sessionId === undefined ? undefined : bindings.get(sessionId)
    if (record !== undefined && isAllowedDatabase(record.database)) return record.database
    if (settings.defaultDatabase !== '' && isAllowedDatabase(settings.defaultDatabase)) return settings.defaultDatabase
    return undefined
  }

  const sessionIdOf = (exec) => {
    const session = exec === null || exec === undefined ? undefined : exec.agent?.session
    return session === null || session === undefined ? undefined : session.id
  }

  const systemSessionId = (context) => {
    const agent = context === null || context === undefined ? undefined : context.agent
    return agent === null || agent === undefined ? undefined : agent.session?.id
  }

  const optionalText = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)

  /** Resolve the database for a tool call and refuse one outside the allowlist. */
  const requireDatabase = (override, exec) => {
    const database = override ?? boundDatabase(sessionIdOf(exec))
    if (database === undefined) {
      throw new Error('本会话尚未绑定数据库：先调用 mysql_use_database 绑定，或让用户用 /db 选择')
    }
    if (!isAllowedDatabase(database)) throw new Error(`库 \`${database}\` 不可用`)
    return database
  }

  /**
   * Write a result too large to render into the Session workspace, so the model
   * can point the user at the full data instead of losing it.
   * @returns the absolute file path, or '' when no workspace is available.
   */
  async function spillResult(exec, database, columns, rows, format) {
    try {
      const workingDirectory = ctx.get('workingDirectory')
      const agent = exec === null || exec === undefined ? undefined : exec.agent
      if (workingDirectory === undefined || agent === undefined) return ''
      const directory = await workingDirectory.ensure(agent, exec.signal)
      const target = path.join(directory, 'mysql-exports')
      await fs.promises.mkdir(target, { recursive: true })
      const stamp = new Date().toISOString().replace(/[:.]/g, '-')
      const file = path.join(target, `${safeSegment(database)}-${stamp}.${format}`)
      if (format === 'xlsx') {
        await fs.promises.writeFile(file, buildXlsx({ sheetName: database, columns, rows }))
      } else if (format === 'json') {
        await writeLines(file, jsonArrayLines(columns, rows))
      } else if (format === 'jsonl') {
        await writeLines(file, jsonLines(columns, rows))
      } else {
        await writeLines(file, csvLines(columns, rows))
      }
      return file
    } catch (cause) {
      ctx.logger?.warn?.('mysql-db: 导出结果失败：%o', cause)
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
        + '先用 mysql_schema 看表清单/列，mysql_ddl 看建表语句、索引与外键，'
        + '再用 mysql_query 执行单条只读 SQL（SELECT/SHOW/DESC/EXPLAIN/WITH）；'
        + 'mysql_profile 可做字段画像，mysql_search 可按名字或注释搜表和列。'
        + '日期以 YYYY-MM-DD HH:mm:ss 字符串返回。结果很大时完整数据会写到工作区文件，模型只看到前 200 行。'
    },
  })

  // ---- Tools --------------------------------------------------------------

  const objectSchema = (properties, required) => ({
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required === undefined ? {} : { required }),
  })

  const databaseProperty = {
    type: 'string',
    description: 'Optional database override; defaults to the conversation\'s bound database.',
  }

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
        const lines = value.databases.map(entry => `- ${entry.name}（${entry.tables} 张表，${formatBytes(entry.sizeBytes)}）`)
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
      const databases = await listDatabases(exec?.signal)
      return { bound: boundDatabase(sessionIdOf(exec)) ?? '', databases }
    },
  })

  ctx.tools.register({
    name: 'mysql_use_database',
    description: 'Bind this conversation to one MySQL database. Call it when the user names the database to analyze; every later query in this conversation reads that database by default.',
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
        const available = (await listDatabases(exec?.signal)).map(entry => entry.name)
        throw new Error(`库 \`${requested}\` 不在可用列表里。可用：${available.join('、') || '（无）'}`)
      }
      const sessionId = sessionIdOf(exec)
      if (sessionId === undefined) throw new Error('无法确定当前会话，不能绑定数据库')
      const previous = boundDatabase(sessionId) ?? ''
      await bindings.set(sessionId, requested)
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
        database: databaseProperty,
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
      const override = optionalText(args.database)
      const database = requireDatabase(override, exec)
      const table = optionalText(args.table)
      const described = await describeDatabase(database, table, exec?.signal)
      if (table !== undefined && described.tables.length === 0) {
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
    name: 'mysql_ddl',
    description: 'Show one table\'s CREATE TABLE statement, indexes and foreign keys. Use it when column names and types are not enough, for example before writing joins or explaining constraints.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['table'],
      properties: {
        table: { type: 'string', description: 'Exact table name.' },
        database: databaseProperty,
      },
    },
    timeoutMs: settings.queryTimeoutMs + 5000,
    output: {
      schema: objectSchema({
        database: { type: 'string' },
        table: { type: 'string' },
        ddl: { type: 'string' },
        indexes: {
          type: 'array',
          items: objectSchema({
            name: { type: 'string' },
            unique: { type: 'boolean' },
            type: { type: 'string' },
            columns: { type: 'array', items: { type: 'string' } },
          }, ['name', 'unique', 'type', 'columns']),
        },
        foreignKeys: {
          type: 'array',
          items: objectSchema({
            name: { type: 'string' },
            columns: { type: 'array', items: { type: 'string' } },
            referencedTable: { type: 'string' },
            referencedColumns: { type: 'array', items: { type: 'string' } },
          }, ['name', 'columns', 'referencedTable', 'referencedColumns']),
        },
      }, ['database', 'table', 'ddl', 'indexes', 'foreignKeys']),
      render: (_args, value) => {
        const lines = [boundLine(value.database), `表 \`${value.table}\``]
        if (value.ddl !== '') lines.push('', '```sql', value.ddl, '```')
        if (value.indexes.length === 0) {
          lines.push('', '（没有二级索引）')
        } else {
          lines.push('', `索引（${value.indexes.length}）：`)
          for (const index of value.indexes) {
            lines.push(`- ${index.name}${index.unique ? '（UNIQUE）' : ''}：${index.columns.join(', ')}${index.type === '' ? '' : ` · ${index.type}`}`)
          }
        }
        if (value.foreignKeys.length > 0) {
          lines.push('', `外键（${value.foreignKeys.length}）：`)
          for (const key of value.foreignKeys) {
            lines.push(`- ${key.name}：${key.columns.join(', ')} → ${key.referencedTable}(${key.referencedColumns.join(', ')})`)
          }
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args, exec) => {
      const table = optionalText(args.table)
      if (table === undefined) throw new Error('table 不能为空')
      const database = requireDatabase(optionalText(args.database), exec)
      const described = await describeDdl(database, table, exec?.signal)
      return { database, table, ...described }
    },
  })

  ctx.tools.register({
    name: 'mysql_profile',
    description: 'Profile one table in one pass: row count in a sample, null counts/ratios, distinct counts and min/max per column. Use it to understand data quality before writing detailed queries.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['table'],
      properties: {
        table: { type: 'string', description: 'Exact table name.' },
        sample: {
          type: 'integer',
          description: 'Rows sampled from the table; 0 profiles the full table. Defaults to 5000.',
        },
        database: databaseProperty,
      },
    },
    timeoutMs: settings.queryTimeoutMs + 5000,
    output: {
      schema: objectSchema({
        database: { type: 'string' },
        table: { type: 'string' },
        sampleLimit: { type: 'integer' },
        sampledRows: { type: 'integer' },
        tableRows: { type: 'integer' },
        sizeBytes: { type: 'integer' },
        columns: {
          type: 'array',
          items: objectSchema({
            name: { type: 'string' },
            type: { type: 'string' },
            nulls: { type: 'integer' },
            nullRatio: { type: 'number' },
            distinct: { type: 'integer' },
            min: { type: 'string' },
            max: { type: 'string' },
          }, ['name', 'type', 'nulls', 'nullRatio', 'distinct', 'min', 'max']),
        },
      }, ['database', 'table', 'sampleLimit', 'sampledRows', 'tableRows', 'sizeBytes', 'columns']),
      render: (_args, value) => {
        const scope = value.sampleLimit > 0 ? `样本 ${value.sampledRows} 行` : `全表 ${value.sampledRows} 行`
        const lines = [
          boundLine(value.database),
          `表 \`${value.table}\` · ${scope} · 表约 ${value.tableRows} 行 / ${formatBytes(value.sizeBytes)}`,
          '',
          '| 列 | 类型 | 空值 | 空值率 | 唯一值 | 最小 | 最大 |',
          '| --- | --- | --- | --- | --- | --- | --- |',
        ]
        for (const column of value.columns) {
          lines.push(`| ${column.name} | ${column.type} | ${column.nulls} | ${column.nullRatio} | ${column.distinct} | ${renderCell(column.min, 40)} | ${renderCell(column.max, 40)} |`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args, exec) => {
      const table = optionalText(args.table)
      if (table === undefined) throw new Error('table 不能为空')
      const database = requireDatabase(optionalText(args.database), exec)
      const sample = Number.isInteger(args.sample) && args.sample >= 0
        ? Math.min(args.sample, ABSOLUTE_ROW_CAP)
        : 5000
      const profiled = await profileTable(database, table, sample, exec?.signal)
      return { database, table, sampleLimit: sample, ...profiled }
    },
  })

  ctx.tools.register({
    name: 'mysql_search',
    description: 'Search table and column names or comments for a literal substring. Use it to locate a table or column when the database has many objects.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['term'],
      properties: {
        term: { type: 'string', description: 'Literal text to look for; % and _ are not wildcards.' },
        database: databaseProperty,
        limit: { type: 'integer', description: 'Maximum matches to return (1-200). Defaults to 50.' },
      },
    },
    output: {
      schema: objectSchema({
        term: { type: 'string' },
        matches: {
          type: 'array',
          items: objectSchema({
            database: { type: 'string' },
            table: { type: 'string' },
            column: { type: 'string' },
            kind: { type: 'string' },
            type: { type: 'string' },
            comment: { type: 'string' },
          }, ['database', 'table', 'column', 'kind', 'type', 'comment']),
        },
      }, ['term', 'matches']),
      render: (_args, value) => {
        if (value.matches.length === 0) {
          return [{ type: 'text', text: `没有匹配 “${value.term}” 的表或列。` }]
        }
        const lines = [`匹配 “${value.term}” 的对象（${value.matches.length}）：`]
        for (const match of value.matches) {
          const label = match.kind === 'table'
            ? `${match.database}.${match.table}（表）`
            : `${match.database}.${match.table}.${match.column}（列 ${match.type}）`
          lines.push(`- ${label}${match.comment === '' ? '' : `：${match.comment}`}`)
        }
        return [{ type: 'text', text: lines.join('\n') }]
      },
    },
    execute: async (args, exec) => {
      const term = optionalText(args.term)
      if (term === undefined) throw new Error('term 不能为空')
      const override = optionalText(args.database)
      const database = override === undefined ? undefined : requireDatabase(override, exec)
      const limit = clampInteger(args.limit, 1, 200, 50)
      const matches = await searchSchema(term, database, limit, exec?.signal)
      return { term, matches }
    },
  })

  ctx.tools.register({
    name: 'mysql_query',
    description: 'Run one read-only SQL statement against the bound MySQL database and return the rows. Only SELECT, SHOW, DESC, DESCRIBE, EXPLAIN and WITH are accepted; multiple statements are rejected. Pass maxRows 0 for no row limit; above 5000 rows the full result is written to a workspace file and only the first 200 rows are returned.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['sql'],
      properties: {
        sql: { type: 'string', description: 'One read-only SQL statement, without a trailing semicolon.' },
        maxRows: { type: 'integer', description: 'Rows for this call; 0 means no limit. Defaults to the configured value (0 = unlimited).' },
        export: { type: 'boolean', description: 'Write the result to a workspace file even when it is small.' },
        exportFormat: {
          type: 'string',
          enum: ['csv', 'json', 'jsonl', 'xlsx'],
          description: 'File format when the result is exported. Defaults to the configured format (csv).',
        },
        database: databaseProperty,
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
        spillFormat: { type: 'string' },
      }, ['database', 'columns', 'rows', 'rowCount', 'truncated', 'elapsedMs', 'spillPath', 'spillFormat']),
      render: (_args, value) => {
        const header = `${boundLine(value.database)} · ${value.rowCount} 行 · ${value.elapsedMs}ms`
        const table = renderTable(value.columns, value.rows)
        let notes = ''
        if (value.spillPath !== '') {
          notes = `\n共 ${value.rowCount} 行，这里只显示前 ${value.rows.length} 行；`
            + `完整结果（${value.spillFormat.toUpperCase()}）已保存为：${value.spillPath}`
        } else if (value.truncated) {
          notes = `\n注意：结果已按行数上限截断，只返回前 ${value.rows.length} 行；把 maxRows 设为 0 可取消上限。`
        }
        return [{ type: 'text', text: `${header}\n${table}${notes}` }]
      },
    },
    execute: async (args, exec) => {
      const override = optionalText(args.database)
      const database = requireDatabase(override, exec)
      const raw = typeof args.sql === 'string' ? args.sql.trim() : ''
      if (raw === '') throw new Error('sql 不能为空')
      const head = statementHead(raw)
      if (head === '') throw new Error('sql 只有注释，没有语句')
      if (!READ_ONLY_START.test(head)) {
        throw new Error('当前插件是只读模式，只接受 SELECT / SHOW / DESC / DESCRIBE / EXPLAIN / WITH 开头的单条语句。')
      }
      const dangerous = dangerousSqlReason(raw)
      if (dangerous !== '') throw new Error(`只读模式拒绝该语句：${dangerous}。`)
      const sql = raw.replace(/;\s*$/, '')
      const requestedCap = Number.isInteger(args.maxRows) && args.maxRows >= 0
        ? Math.min(args.maxRows, ABSOLUTE_ROW_CAP)
        : settings.maxRows
      const cap = requestedCap === 0 ? 0 : Math.min(requestedCap, ABSOLUTE_ROW_CAP)
      const result = await run(database, sql, cap, { signal: exec?.signal })
      const columns = result.columns.map(String)
      const format = typeof args.exportFormat === 'string' && EXPORT_FORMATS.has(args.exportFormat)
        ? args.exportFormat
        : settings.exportFormat
      const shouldExport = args.export === true || result.rows.length > INLINE_ROW_LIMIT
      const spillPath = shouldExport
        ? await spillResult(exec, database, columns, result.rows, format)
        : ''
      const rows = spillPath !== '' && result.rows.length > PREVIEW_ROW_LIMIT
        ? result.rows.slice(0, PREVIEW_ROW_LIMIT)
        : result.rows
      return {
        database,
        columns,
        rows,
        rowCount: result.rowCount,
        truncated: result.truncated,
        elapsedMs: result.elapsedMs,
        spillPath,
        spillFormat: spillPath === '' ? '' : format,
      }
    },
  })

  // ---- Web routes for the composer picker --------------------------------

  ctx.inject(['webServer'], (webCtx) => {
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
      let tooLarge = false
      req.on('data', (chunk) => {
        if (tooLarge) return
        size += chunk.length
        if (size > 65536) {
          tooLarge = true
          chunks.length = 0
          reject(new Error('请求内容过大'))
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (!tooLarge) resolve(Buffer.concat(chunks).toString('utf8'))
      })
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
    webCtx.effect(() => webCtx.on('webserver/index-inject', (table) => {
      if (table.some(row => row !== null && typeof row === 'object' && row.name === '__DSH_MYSQL_BRIDGE__')) return
      table.push({
        kind: 'global',
        name: '__DSH_MYSQL_BRIDGE__',
        value: { token: bridgeToken, plugin: 'dsh-mysql-plugin' },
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
            databases: databases.map(entry => ({ name: entry.name, tables: entry.tables, sizeBytes: entry.sizeBytes })),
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

    /** Validate the connection fields shared by save and test. */
    const readConnectionFields = (payload) => {
      const host = typeof payload.host === 'string' ? payload.host.trim() : ''
      const user = typeof payload.user === 'string' ? payload.user.trim() : ''
      const port = Number(payload.port)
      const defaultDatabase = typeof payload.defaultDatabase === 'string' ? payload.defaultDatabase.trim() : ''
      const passwordMode = payload.passwordMode === 'set' || payload.passwordMode === 'clear' ? payload.passwordMode : 'keep'
      const password = typeof payload.password === 'string' ? payload.password : ''
      const databases = Array.isArray(payload.databases)
        ? [...new Set(payload.databases
          .filter(entry => typeof entry === 'string' && entry.trim() !== '')
          .map(entry => entry.trim()))]
        : []
      const exportFormat = typeof payload.exportFormat === 'string' && EXPORT_FORMATS.has(payload.exportFormat)
        ? payload.exportFormat
        : 'csv'
      const maxRows = Number(payload.maxRows)
      const queryTimeoutMs = Number(payload.queryTimeoutMs)
      if (host === '') return { error: '主机地址不能为空' }
      if (user === '') return { error: '用户名不能为空' }
      if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: '端口必须是 1-65535 的整数' }
      if (!Number.isInteger(maxRows) || maxRows < 0 || maxRows > ABSOLUTE_ROW_CAP) {
        return { error: `行数上限必须是 0-${ABSOLUTE_ROW_CAP} 的整数（0 表示不限制）` }
      }
      if (!Number.isInteger(queryTimeoutMs) || queryTimeoutMs < 1000 || queryTimeoutMs > 600000) {
        return { error: '超时必须是 1000-600000 的整数毫秒' }
      }
      if (passwordMode === 'set' && password === '') return { error: '密码不能为空；不想改就保持原样' }
      if (databases.some(entry => SYSTEM_SCHEMAS.has(entry.toLowerCase()))) {
        return { error: '系统库不能加入白名单' }
      }
      return { host, user, port, defaultDatabase, passwordMode, password, databases, exportFormat, maxRows, queryTimeoutMs }
    }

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
            databases: settings.databases,
            maxRows: settings.maxRows,
            queryTimeoutMs: settings.queryTimeoutMs,
            exportFormat: settings.exportFormat,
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
        const fields = readConnectionFields(payload)
        if (fields.error !== undefined) return reply(res, 400, { ok: false, error: fields.error })

        try {
          await editor.edit(entry, (current) => {
            const next = {
              ...current,
              host: fields.host,
              port: fields.port,
              user: fields.user,
              defaultDatabase: fields.defaultDatabase,
              databases: fields.databases,
              maxRows: fields.maxRows,
              queryTimeoutMs: fields.queryTimeoutMs,
              exportFormat: fields.exportFormat,
            }
            if (fields.passwordMode === 'set') next.password = fields.password
            if (fields.passwordMode === 'clear') next.password = ''
            // Removed from the schema in 0.3.0; drop it from older row configs.
            delete next.allowWrite
            return next
          })
          // The plugin restarts on an ordinary config write, so this reply may
          // not reach the page. The browser polls /config afterwards and
          // confirms the values it actually sees.
          return reply(res, 200, { ok: true, restarting: true })
        } catch (cause) {
          return reply(res, 502, { ok: false, error: describeFailure('保存配置失败：', cause) })
        }
      },
    })

    webCtx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-mysql/config/test',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!authorized(req, peer)) return reply(res, 403, { ok: false, error: 'forbidden' })
        if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method not allowed' })
        let payload
        try {
          payload = JSON.parse(await readBody(req) || '{}')
        } catch {
          return reply(res, 400, { ok: false, error: '请求内容不是合法 JSON' })
        }
        const fields = readConnectionFields({ ...payload, maxRows: 0, queryTimeoutMs: settings.queryTimeoutMs })
        if (fields.error !== undefined) return reply(res, 400, { ok: false, error: fields.error })
        const password = fields.passwordMode === 'set'
          ? fields.password
          : fields.passwordMode === 'clear'
            ? ''
            : settings.password
        let connection
        try {
          connection = await mysql.createConnection({
            host: fields.host,
            port: fields.port,
            user: fields.user,
            password,
            connectTimeout: CONNECT_TIMEOUT_MS,
            multipleStatements: false,
            charset: 'utf8mb4',
          })
          // `DATABASES` is a reserved word in MySQL 5.7/8.0, so it cannot be
          // used as an unquoted alias; `schemaCount` is valid on every server.
          const [rows] = await connection.query(
            'SELECT COUNT(*) AS schemaCount, VERSION() AS serverVersion FROM information_schema.SCHEMATA',
          )
          const first = Array.isArray(rows) && rows.length > 0 ? rows[0] : undefined
          const databases = first ? toInteger(first.schemaCount ?? Object.values(first)[0]) : 0
          const serverVersion = first && first.serverVersion !== undefined ? String(first.serverVersion) : ''
          return reply(res, 200, { ok: true, databases, serverVersion })
        } catch (cause) {
          return reply(res, 200, { ok: false, error: describeFailure('连接失败：', cause) })
        } finally {
          try {
            await connection?.end()
          } catch {
            // the connection may already be closed
          }
        }
      },
    })

    webCtx.webServer.register({
      kind: 'exact',
      path: '/api/dsh-mysql/bind',
      auth: 'required',
      handler: async (req, res, peer) => {
        if (!authorized(req, peer)) return reply(res, 403, { ok: false, error: 'forbidden' })
        if (req.method !== 'POST') return reply(res, 405, { ok: false, error: 'method not allowed' })
        try {
          const raw = await readBody(req)
          const payload = raw === '' ? {} : JSON.parse(raw)
          const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId : ''
          const database = typeof payload.database === 'string' ? payload.database.trim() : ''
          if (sessionId === '') return reply(res, 400, { ok: false, error: 'sessionId 不能为空' })
          if (database === '') {
            await bindings.clear(sessionId)
            return reply(res, 200, { ok: true, bound: '' })
          }
          if (!isAllowedDatabase(database)) {
            return reply(res, 200, { ok: false, error: `库 \`${database}\` 不在可用列表里` })
          }
          await bindings.set(sessionId, database)
          return reply(res, 200, { ok: true, bound: database })
        } catch (cause) {
          return reply(res, 400, { ok: false, error: cause instanceof Error ? cause.message : String(cause) })
        }
      },
    })
  })

  ctx.inject(['commands'], commandCtx => commandCtx.commands.register({
    definitionId: 'dsh-mysql-plugin',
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
          const lines = databases.map(entry => `- ${entry.name}（${entry.tables} 张表，${formatBytes(entry.sizeBytes)}）`)
          return { kind: 'success', text: `可选数据库：\n${lines.join('\n')}\n用 /db <库名> 绑定。` }
        }
        if (text === 'off' || text === 'none') {
          if (sessionId === undefined) return { kind: 'error', text: '无法确定当前会话。' }
          const existed = await bindings.clear(sessionId)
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
        await bindings.set(sessionId, text)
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
