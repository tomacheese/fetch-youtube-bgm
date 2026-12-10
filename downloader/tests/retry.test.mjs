import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const { withRetry, throttle } = await import(
  pathToFileURL(path.resolve(process.cwd(), 'src/retry.ts')).href
)
const http = (status) => Object.assign(new Error(`status ${status}`), { response: { status } })

test('withRetry retries 503 with exponential backoff then succeeds', async () => {
  const waits = []
  let calls = 0
  const result = await withRetry(
    async () => {
      if (++calls < 3) throw http(503)
      return 'ok'
    },
    3,
    100,
    async (ms) => { waits.push(ms) },
  )
  assert.equal(result, 'ok')
  assert.deepEqual(waits, [100, 200])
})

test('withRetry gives up after retries and does not retry non-transient errors', async () => {
  let calls = 0
  await assert.rejects(withRetry(async () => { calls++; throw http(429) }, 2, 1, async () => {}))
  assert.equal(calls, 3)
  calls = 0
  await assert.rejects(withRetry(async () => { calls++; throw http(404) }, 2, 1, async () => {}))
  assert.equal(calls, 1)
})

test('throttle spaces calls at least the interval apart', async () => {
  const t0 = Date.now()
  await Promise.all([throttle(100), throttle(100), throttle(100)])
  assert.ok(Date.now() - t0 >= 190)
})
