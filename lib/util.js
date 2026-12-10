/**
 * Pure helpers shared by the Host half: JSON-safe values, Markdown tables,
 * CSV cells, SQL statement inspection and database error messages. Nothing in
 * this file touches the network, the filesystem or a Cordis context, so the
 * unit tests import it directly.
 */

/** One JSON value that is safe to put into a tool result. */
export function toJsonValue(value) {
  if (value === null || value === undefined) return null
  const kind = typeof value
  if (kind === 'string' || kind === 'boolean') return value
  if (kind === 'number') return Number.isFinite(value) ? value : String(value)
  if (kind === 'bigint') return value.toString()
  if (value instanceof Date) {
    // mysql2 returns Date objects only when dateStrings is off; stringifying in
    // the server's time zone avoids turning local DATETIME into UTC.
    const pad = number => String(number).padStart(2, '0')
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
      + ` ${pad(value.getHours())}:${pad(value.getMinutes())}:${pad(value.getSeconds())}`
  }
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
export function toInteger(value) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? Math.trunc(number) : 0
}

/** Clamp an integer option, falling back when the value is not an integer. */
export function clampInteger(value, minimum, maximum, fallback) {
  if (!Number.isInteger(value)) return fallback
  return Math.min(Math.max(value, minimum), maximum)
}

/** 1234567 -> "1.2 MB". */
export function formatBytes(bytes) {
  const value = toInteger(bytes)
  if (value < 1024) return `${value} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let amount = value / 1024
  let unit = 0
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024
    unit += 1
  }
  return `${Math.round(amount * 10) / 10} ${units[unit]}`
}

/** One cell as it appears in a rendered Markdown table. */
export function renderCell(value, maxLength = 120) {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'string') {
    const flat = value.replace(/\r?\n/g, '\\n').replace(/\|/g, '\\|')
    return flat.length > maxLength ? `${flat.slice(0, maxLength - 3)}...` : flat
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return renderCell(JSON.stringify(value), maxLength)
  } catch {
    return renderCell(String(value), maxLength)
  }
}

/** A Markdown table the model and the user can read directly. */
export function renderTable(columns, rows) {
  if (columns.length === 0) return '（没有结果列）'
  const head = `| ${columns.map(column => String(column).replace(/\|/g, '\\|')).join(' | ')} |`
  const divider = `| ${columns.map(() => '---').join(' | ')} |`
  const body = rows.map(row => `| ${row.map(cell => renderCell(cell)).join(' | ')} |`)
  return [head, divider, ...body].join('\n')
}

/** Strip leading comments and a trailing semicolon; return the statement head. */
export function statementHead(sql) {
  let text = String(sql).trim()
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
 * Replace comments, string literals and quoted identifiers with spaces so a
 * keyword check cannot be fooled by a comment or a literal. This is not a SQL
 * parser; the database's read-only transaction remains the real boundary.
 */
export function maskSql(sql) {
  const text = String(sql)
  let masked = ''
  let index = 0
  while (index < text.length) {
    const character = text[index]
    const next = text[index + 1]
    if (character === "'" || character === '"') {
      const quote = character
      index += 1
      while (index < text.length) {
        if (text[index] === '\\') {
          index += 2
          continue
        }
        if (text[index] === quote) {
          if (text[index + 1] === quote) {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      masked += ' '
      continue
    }
    if (character === '`') {
      index += 1
      while (index < text.length) {
        if (text[index] === '`') {
          if (text[index + 1] === '`') {
            index += 2
            continue
          }
          index += 1
          break
        }
        index += 1
      }
      masked += ' '
      continue
    }
    if (character === '-' && next === '-' && (index === 0 || /\s/.test(text[index - 1]))
      && (text[index + 2] === undefined || /\s/.test(text[index + 2]))) {
      const newline = text.indexOf('\n', index)
      index = newline === -1 ? text.length : newline + 1
      masked += ' '
      continue
    }
    if (character === '#') {
      const newline = text.indexOf('\n', index)
      index = newline === -1 ? text.length : newline + 1
      masked += ' '
      continue
    }
    if (character === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2)
      const bodyEnd = end === -1 ? text.length : end
      if (text[index + 2] === '!') {
        // MySQL version comment (`/*!50000 ... */`) is executed by the server,
        // so its body must stay visible to the keyword check.
        const body = text.slice(index + 3, bodyEnd).replace(/^\d{5,6}/, '')
        masked += ` ${body} `
      } else {
        masked += ' '
      }
      index = end === -1 ? text.length : end + 2
      continue
    }
    masked += character
    index += 1
  }
  return masked
}

const DANGEROUS_RULES = [
  { pattern: /\binto\s+(?:outfile|dumpfile)\b/i, reason: 'INTO OUTFILE / DUMPFILE 会写服务器文件' },
  { pattern: /\bload_file\s*\(/i, reason: 'LOAD_FILE 会读服务器文件' },
  { pattern: /\b(?:get_lock|release_lock|sleep|benchmark)\s*\(/i, reason: '锁定与延时函数会占用数据库连接' },
  { pattern: /\bfor\s+update\b/i, reason: 'FOR UPDATE 会给行加锁' },
  { pattern: /\block\s+in\s+share\s+mode\b/i, reason: 'LOCK IN SHARE MODE 会阻塞写入' },
]

/**
 * Return the reason a statement is refused even though its first keyword is
 * read-only, or '' when it looks acceptable.
 */
export function dangerousSqlReason(sql) {
  const masked = maskSql(sql)
  for (const rule of DANGEROUS_RULES) {
    if (rule.pattern.test(masked)) return rule.reason
  }
  const head = statementHead(sql)
  if (/^with\b/i.test(head) && /\b(?:insert|update|delete|replace)\b/i.test(masked)) {
    return 'WITH 后面只能跟 SELECT，不能跟写语句'
  }
  return ''
}

/** MySQL identifier quoting (`a``b`). */
export function escapeIdentifier(name) {
  return `\`${String(name).replace(/`/g, '``')}\``
}

/** A literal `%term%` LIKE pattern using `!` as the escape character. */
export function likePattern(term) {
  const escaped = String(term)
    .replace(/\\/g, '\\\\')
    .replace(/!/g, '!!')
    .replace(/%/g, '!%')
    .replace(/_/g, '!_')
  return `%${escaped}%`
}

/** One CSV cell, with an Excel formula-injection guard for text values. */
export function csvCell(value) {
  if (value === null || value === undefined) return ''
  let text
  if (typeof value === 'string') {
    text = value
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  } else if (typeof value === 'number' || typeof value === 'boolean') {
    text = String(value)
  } else {
    try {
      text = JSON.stringify(value)
    } catch {
      text = String(value)
    }
  }
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/** A filesystem-safe file name segment. */
export function safeSegment(name) {
  return String(name).replace(/[^\w.-]/g, '_').slice(0, 80) || 'result'
}

/** The driver/server error code, when there is one. */
export function errorCode(cause) {
  return cause !== null && cause !== undefined && typeof cause.code === 'string' ? cause.code : ''
}

/** "ER_ACCESS_DENIED_ERROR：Access denied..." — code kept for diagnosis. */
export function errorDetail(cause) {
  const message = cause instanceof Error ? cause.message : String(cause)
  const code = errorCode(cause)
  return code !== '' && !message.includes(code) ? `${code}：${message}` : message
}

/** A short next step for the common local failure modes. */
export function errorAdvice(code) {
  switch (code) {
    case 'ER_ACCESS_DENIED_ERROR':
    case 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR':
    case 'ER_HOST_NOT_PRIVILEGED':
      return '账号或密码不正确，或该账号不允许从本机连接；可在设置页用「测试连接」确认'
    case 'ECONNREFUSED':
      return 'MySQL 没有在该主机/端口监听：确认服务已启动、端口正确'
    case 'ETIMEDOUT':
    case 'EHOSTUNREACH':
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return '连不上该主机：检查地址、网络与防火墙'
    case 'PROTOCOL_CONNECTION_LOST':
    case 'ECONNRESET':
      return '连接被服务器断开：稍后重试，或检查 MySQL 的 wait_timeout'
    case 'ER_BAD_DB_ERROR':
      return '数据库不存在，先用 mysql_databases 看可用库'
    case 'ER_NO_SUCH_TABLE':
    case 'ER_UNKNOWN_TABLE':
      return '表不存在，先用 mysql_schema 看表名'
    case 'ER_QUERY_TIMEOUT':
    case 'PROTOCOL_SEQUENCE_TIMEOUT':
      return '查询超时：缩小范围、加 WHERE/LIMIT，或在设置页调大超时'
    case 'ER_QUERY_INTERRUPTED':
      return '查询被中断（可能被取消或服务器停止）'
    case 'ER_PARSE_ERROR':
      return 'SQL 语法错误，检查引号、括号与关键字'
    default:
      return ''
  }
}

/** A one-line failure message: prefix + detail + actionable advice. */
export function describeFailure(prefix, cause) {
  const advice = errorAdvice(errorCode(cause))
  return `${prefix}${errorDetail(cause)}${advice === '' ? '' : `。${advice}`}`
}
