import assert from 'node:assert/strict'
import test from 'node:test'
import { pages } from '../src/events.ts'

test('A lower API limit does not truncate tasks or skip rows', async () => {
  const tasks = Array.from({ length: 450 }, (_, id) => id)
  const offsets = []
  const result = await pages(async (from, to) => {
    offsets.push(from)
    const end = Math.min(to + 1, from + 200)
    return { data: tasks.slice(from, end), count: from === 0 ? tasks.length : null, error: null }
  }, 1000)
  assert.deepEqual(result, tasks)
  assert.deepEqual(offsets, [0, 200, 400])
})

test('A full page with an exact total needs no extra request', async () => {
  const result = await pages(async (from, to) => {
    assert.deepEqual([from, to], [0, 999])
    return { data: Array(1000).fill(1), count: 1000, error: null }
  }, 1000)
  assert.equal(result.length, 1000)
})

test('An error on a later page rejects the whole list', async () => {
  await assert.rejects(pages(async (from) => from === 0
    ? { data: [1], count: 2, error: null }
    : { data: null, error: new Error('denied') }, 1000))
})
