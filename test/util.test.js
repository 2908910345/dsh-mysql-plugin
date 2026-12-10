import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveConfig, injectBridgeToken } from '../index.js'
import {
  clampInteger,
  csvCell,
  dangerousSqlReason,
  describeFailure,
  errorDetail,
  escapeIdentifier,
  formatBytes,
  likePattern,
  renderCell,
  renderTable,
  statementHead,
  toInteger,
  toJsonValue,
} from '../lib/util.js'
import { columnName } from '../lib/xlsx.js'

test('statementHead strips leading comments', () => {
  assert.equal(statementHead('  -- note\nSELECT 1'), 'SELECT 1')
  assert.equal(statementHead('# note\n/* x */ SHOW TABLES'), 'SHOW TABLES')
  assert.equal(statementHead('-- only a comment'), '')
  assert.equal(statementHead('/* unclosed'), '')
})

test('dangerousSqlReason refuses file access and locking helpers', () => {
  assert.equal(dangerousSqlReason('SELECT * FROM users LIMIT 5'), '')
  assert.match(dangerousSqlReason("SELECT * INTO OUTFILE '/tmp/x' FROM users"), /OUTFILE/)
  assert.match(dangerousSqlReason("SELECT LOAD_FILE('/etc/passwd')"), /LOAD_FILE/)
  assert.match(dangerousSqlReason('SELECT SLEEP(10)'), /延时/)
  assert.match(dangerousSqlReason('SELECT * FROM users FOR UPDATE'), /FOR UPDATE/)
  assert.match(dangerousSqlReason('WITH t AS (SELECT 1) DELETE FROM users'), /WITH/)
})

test('dangerousSqlReason ignores keywords inside literals and comments', () => {
  assert.equal(dangerousSqlReason("SELECT 'into outfile' AS note"), '')
  assert.equal(dangerousSqlReason('SELECT 1 /* INTO OUTFILE */'), '')
  assert.equal(dangerousSqlReason("SELECT '-- LOAD_FILE(1)' AS note"), '')
})

test('dangerousSqlReason reads MySQL version comments as code', () => {
  assert.match(dangerousSqlReason("SELECT 1 /*!50000 INTO OUTFILE '/tmp/x' */"), /OUTFILE/)
  assert.match(dangerousSqlReason('SELECT 1 /*!50000 LOAD_FILE(1) */'), /LOAD_FILE/)
})

test('csvCell guards formulas and quotes', () => {
  assert.equal(csvCell('plain'), 'plain')
  assert.equal(csvCell('=1+1'), "'=1+1")
  assert.equal(csvCell('a,b'), '"a,b"')
  assert.equal(csvCell('say "hi"'), '"say ""hi"""')
  assert.equal(csvCell(null), '')
  assert.equal(csvCell(42), '42')
  assert.equal(csvCell(0), '0')
})

test('renderCell and renderTable escape table syntax', () => {
  assert.equal(renderCell('a|b'), 'a\\|b')
  assert.equal(renderCell('a\nb'), 'a\\nb')
  assert.equal(renderCell('abcdef', 5), 'ab...')
  const table = renderTable(['id', 'name'], [[1, 'a|b']])
  assert.equal(table.split('\n')[0], '| id | name |')
  assert.match(table, /a\\\|b/)
})

test('toJsonValue handles driver types', () => {
  assert.equal(toJsonValue(10n), '10')
  assert.equal(toJsonValue(Buffer.from('0f', 'hex')), '0f')
  assert.equal(toJsonValue(Number.POSITIVE_INFINITY), 'Infinity')
  const date = new Date(2026, 0, 2, 3, 4, 5)
  assert.equal(toJsonValue(date), '2026-01-02 03:04:05')
  const decimal = { constructor: { name: 'Decimal' }, toString: () => '12.30' }
  assert.equal(toJsonValue(decimal), '12.30')
  assert.deepEqual(toJsonValue([1, null]), [1, null])
})

test('toInteger and clampInteger', () => {
  assert.equal(toInteger('42'), 42)
  assert.equal(toInteger(null), 0)
  assert.equal(toInteger('nope'), 0)
  assert.equal(clampInteger(5, 0, 10, 99), 5)
  assert.equal(clampInteger(-1, 0, 10, 99), 0)
  assert.equal(clampInteger(11, 0, 10, 99), 10)
  assert.equal(clampInteger('5', 0, 10, 99), 99)
})

test('identifier and LIKE helpers', () => {
  assert.equal(escapeIdentifier('weird`name'), '`weird``name`')
  assert.equal(likePattern('a%b_c!'), '%a!%b!_c!!%')
  assert.equal(likePattern('a\\b'), '%a\\\\b%')
})

test('errorDetail keeps the driver code and adds advice', () => {
  const error = Object.assign(new Error('Access denied for user'), { code: 'ER_ACCESS_DENIED_ERROR' })
  assert.match(errorDetail(error), /ER_ACCESS_DENIED_ERROR/)
  const message = describeFailure('连接 MySQL 失败（127.0.0.1:3306）：', error)
  assert.match(message, /测试连接/)
  assert.equal(describeFailure('失败：', new Error('boom')), '失败：boom')
})

test('formatBytes', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(2048), '2 KB')
  assert.equal(formatBytes(3 * 1024 * 1024), '3 MB')
})

test('resolveConfig normalizes fields', () => {
  const defaults = resolveConfig(undefined)
  assert.equal(defaults.host, '127.0.0.1')
  assert.equal(defaults.port, 3306)
  assert.equal(defaults.exportFormat, 'csv')
  assert.equal(defaults.maxRows, 0)
  assert.deepEqual(defaults.databases, [])

  const raw = resolveConfig({
    host: ' db.local ',
    port: 3307,
    user: ' reader ',
    databases: ['a', ' a ', '', 'b', 'b'],
    maxRows: 9_999_999,
    queryTimeoutMs: 50,
    exportFormat: 'XLSX',
    stateFile: 'C:/tmp/bindings.json',
  })
  assert.equal(raw.host, 'db.local')
  assert.equal(raw.port, 3307)
  assert.equal(raw.user, 'reader')
  assert.deepEqual(raw.databases, ['a', 'b'])
  assert.equal(raw.maxRows, 200000)
  assert.equal(raw.queryTimeoutMs, 1000)
  assert.equal(raw.exportFormat, 'xlsx')
  assert.equal(raw.stateFile, 'C:/tmp/bindings.json')
})

test('injectBridgeToken appends before </body>', () => {
  const html = injectBridgeToken('<html><body>hi</body></html>', 'tok')
  assert.match(html, /__DSH_MYSQL_BRIDGE__/)
  assert.match(html, /tok/)
  assert.ok(html.indexOf('__DSH_MYSQL_BRIDGE__') < html.indexOf('</body>'))
})

test('columnName covers the carry into two letters', () => {
  assert.equal(columnName(0), 'A')
  assert.equal(columnName(25), 'Z')
  assert.equal(columnName(26), 'AA')
  assert.equal(columnName(701), 'ZZ')
  assert.equal(columnName(702), 'AAA')
})
