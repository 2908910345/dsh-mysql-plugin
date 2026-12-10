import test from 'node:test'
import assert from 'node:assert/strict'
import { buildXlsx } from '../lib/xlsx.js'

/** Read stored (uncompressed) ZIP entries back out of an archive. */
function readStoredZip(buffer) {
  const entries = new Map()
  let offset = 0
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const size = buffer.readUInt32LE(offset + 18)
    const nameLength = buffer.readUInt16LE(offset + 26)
    const extraLength = buffer.readUInt16LE(offset + 28)
    const name = buffer.subarray(offset + 30, offset + 30 + nameLength).toString('utf8')
    const start = offset + 30 + nameLength + extraLength
    entries.set(name, buffer.subarray(start, start + size).toString('utf8'))
    offset = start + size
  }
  return entries
}

test('buildXlsx produces a stored ZIP with the workbook parts', () => {
  const buffer = buildXlsx({
    sheetName: 'shop',
    columns: ['id', 'name', 'price'],
    rows: [[1, 'apple & pear', 3.5], [2, null, 4]],
  })
  assert.equal(buffer.readUInt32LE(0), 0x04034b50)
  const entries = readStoredZip(buffer)
  assert.ok(entries.has('[Content_Types].xml'))
  assert.ok(entries.has('xl/workbook.xml'))
  assert.ok(entries.has('xl/worksheets/sheet1.xml'))
  const sheet = entries.get('xl/worksheets/sheet1.xml')
  assert.match(sheet, /<c r="A1" t="inlineStr"><is><t xml:space="preserve">id<\/t><\/is><\/c>/)
  assert.match(sheet, /<c r="A2"><v>1<\/v><\/c>/)
  assert.match(sheet, /apple &amp; pear/)
  assert.match(sheet, /<c r="C2"><v>3.5<\/v><\/c>/)
  assert.match(entries.get('xl/workbook.xml'), /name="shop"/)
})

test('buildXlsx sanitizes the sheet name and escapes XML', () => {
  const buffer = buildXlsx({
    sheetName: 'a/b:c*d?e[f]g'.repeat(4),
    columns: ['x'],
    rows: [['<tag> & "quote"']],
  })
  const entries = readStoredZip(buffer)
  const workbook = entries.get('xl/workbook.xml')
  assert.match(workbook, /name="a_b_c_d_e_f_g/)
  assert.ok(!workbook.includes('name="a/b'))
  const sheet = entries.get('xl/worksheets/sheet1.xml')
  assert.match(sheet, /&lt;tag&gt; &amp; &quot;quote&quot;/)
})

test('buildXlsx handles an empty result set', () => {
  const buffer = buildXlsx({ columns: [], rows: [] })
  const entries = readStoredZip(buffer)
  assert.match(entries.get('xl/worksheets/sheet1.xml'), /<sheetData><row r="1"><\/row><\/sheetData>/)
})
