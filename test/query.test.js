import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { collectRows, QueryAbortedError, QueryLimitError } from '../lib/query.js'

function settle(promise) {
  return promise.then(value => ({ value }), error => ({ error }))
}

test('collectRows keeps the cap and counts every row', async () => {
  const query = new EventEmitter()
  const promise = collectRows(query, { cap: 3, absoluteCap: 100 })
  query.emit('fields', [{ name: 'id' }])
  for (const row of [[1], [2], [3], [4], [5]]) query.emit('result', row)
  query.emit('end')
  const result = await promise
  assert.deepEqual(result.rows, [[1], [2], [3]])
  assert.equal(result.rowCount, 5)
  assert.equal(result.truncated, true)
  assert.deepEqual(result.fields, [{ name: 'id' }])
})

test('collectRows with cap 0 keeps everything under the absolute guard', async () => {
  const query = new EventEmitter()
  const promise = collectRows(query, { cap: 0, absoluteCap: 100 })
  query.emit('result', ['a'])
  query.emit('result', ['b'])
  query.emit('end')
  const result = await promise
  assert.equal(result.rows.length, 2)
  assert.equal(result.truncated, false)
})

test('collectRows stops at the absolute guard when cap is 0', async () => {
  const query = new EventEmitter()
  let stopped = false
  const promise = settle(collectRows(query, {
    cap: 0,
    absoluteCap: 2,
    onAbort: () => { stopped = true },
  }))
  query.emit('result', [1])
  query.emit('result', [2])
  query.emit('result', [3])
  const { error } = await promise
  assert.ok(error instanceof QueryLimitError)
  assert.equal(stopped, true)
})

test('collectRows rejects on an abort and calls onAbort', async () => {
  const controller = new AbortController()
  const query = new EventEmitter()
  let stopped = false
  const promise = settle(collectRows(query, {
    cap: 0,
    absoluteCap: 100,
    signal: controller.signal,
    onAbort: () => { stopped = true },
  }))
  query.emit('result', [1])
  controller.abort()
  const { error } = await promise
  assert.ok(error instanceof QueryAbortedError)
  assert.equal(stopped, true)
})

test('collectRows rejects immediately when the signal is already aborted', async () => {
  const controller = new AbortController()
  controller.abort()
  const query = new EventEmitter()
  const { error } = await settle(collectRows(query, {
    cap: 0,
    absoluteCap: 10,
    signal: controller.signal,
  }))
  assert.ok(error instanceof QueryAbortedError)
})

test('collectRows forwards a query error', async () => {
  const query = new EventEmitter()
  const pending = settle(collectRows(query, { cap: 0, absoluteCap: 10 }))
  query.emit('error', new Error('boom'))
  const { error } = await pending
  assert.equal(error.message, 'boom')
})
