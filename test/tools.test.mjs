import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, Config } from '../lib/index.js'

function register(clientTools = true) {
  const tools = new Map()
  apply({
    tools: { register: tool => tools.set(tool.name, tool) },
    skills: { register() {} },
  }, Config({ clientTools }))
  return tools
}

const tools = register()
const exec = { signal: new AbortController().signal }
const success = result => Response.json({ success: true, data: { result } })

test('document tools share validation and route to their own endpoint', async t => {
  const general = register(false)
  for (const name of ['list_documents', 'list_client_documents', 'get_document', 'get_client_document']) {
    assert.equal(general.has(name), !name.includes('client'))
    const tool = tools.get(name)
    const args = name.startsWith('list') ? { keywords: [] } : { titles: ['控件'] }
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      assert.ok(url.endsWith(`/tools/${name}`))
      assert.deepEqual(JSON.parse(init.body), args)
      return success([])
    })
    assert.deepEqual(await tool.execute(args, exec), [])
    await assert.rejects(tool.execute(name.startsWith('list') ? { keywords: [' '] } : { titles: [] }, exec), /non-empty/)
    t.mock.restoreAll()
  }
})

test('compact rendering preserves distinct fields, content whitespace and raw data', () => {
  const raw = { title: 'A', main_title: 'A', h1_title: 'B', total: 0, documents: [], total_results: 3, results: ['a  b\nc'] }
  for (const tool of tools.values()) {
    const [part] = tool.output.render({}, raw)
    assert.equal(part.text, JSON.stringify({ title: 'A', h1_title: 'B', documents: [], total_results: 3, results: raw.results }))
    assert.equal(raw.main_title, 'A')
    assert.equal(raw.total, 0)
  }
})

const list = tools.get('list_documents')
for (const failure of [502, 503, 504, 'ECONNRESET']) {
  test(`retry ${failure} once with the same request and signal`, async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => success('ok'))
    fetch.mock.mockImplementationOnce(async () => {
      if (typeof failure === 'number') return new Response(null, { status: failure })
      throw new TypeError('fetch failed', { cause: { code: failure } })
    })
    assert.equal(await list.execute({}, exec), 'ok')
    assert.equal(fetch.mock.callCount(), 2)
    assert.deepEqual(fetch.mock.calls[0].arguments, fetch.mock.calls[1].arguments)
    assert.equal(fetch.mock.calls[1].arguments[1].signal, exec.signal)
  })
}

test('persistent outages stop after two attempts', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 503 }))
  await assert.rejects(list.execute({}, exec), /HTTP 503/)
  assert.equal(fetch.mock.callCount(), 2)
})

test('do not replay client errors, invalid JSON or rejected queries', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ success: false, error: 'rejected' }))
  fetch.mock.mockImplementationOnce(async () => new Response(null, { status: 400 }))
  fetch.mock.mockImplementationOnce(async () => new Response('{'), 1)
  await assert.rejects(list.execute({}, exec), /HTTP 400/)
  await assert.rejects(list.execute({}, exec), SyntaxError)
  await assert.rejects(list.execute({}, exec), /rejected/)
  assert.equal(fetch.mock.callCount(), 3)
})

test('abort during backoff cancels the retry', async t => {
  const controller = new AbortController()
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    setImmediate(() => controller.abort())
    return new Response(null, { status: 502 })
  })
  await assert.rejects(list.execute({}, { signal: controller.signal }), { name: 'AbortError' })
  assert.equal(fetch.mock.callCount(), 1)
})
