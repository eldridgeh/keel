import assert from 'node:assert/strict'
import test from 'node:test'
import activate, { deactivate } from '../main.mjs'
import { configStamp } from '../src/client.mjs'
import { fileURLToPath } from 'node:url'
import { run } from '../ui/bridge.js'
import { health, handoff } from '../ui/model.js'

test('real worker round trips multi-page UTF-8, filters settings and reports errors', async (t) => {
  let stored
  const handler = {}
  activate({
    panels: { handle: (name, fn) => (handler[name] = fn) },
    host: {
      call: async (op, args) => {
        if (op === 'storage.set') stored = args.value
        if (op === 'storage.get') return { value: stored }
        return { ok: true }
      },
    },
  })
  globalThis.orca = {
    plugin: {
      request: async (name, a) => {
        const payload = JSON.stringify(a)
        assert.ok(Buffer.byteLength(payload) <= 65536)
        const encoded = JSON.stringify(await handler[name](JSON.parse(payload)))
        assert.ok(Buffer.byteLength(encoded) <= 1048576)
        return JSON.parse(encoded)
      },
    },
  }
  t.after(() => {
    deactivate()
    delete globalThis.orca
  })
  assert.deepEqual(await run({ op: 'settings' }), {})
  const config = fileURLToPath(import.meta.url)
  const binding = await configStamp(config)
  const bigName = '雪🚢\n"'.repeat(40233)
  await run({
    op: 'save',
    config,
    binding,
    text: 'not a navigation setting',
    context: 'k3s',
    kind: 'pods',
    name: bigName,
    namespace: 'qa',
    ns: 'qa',
    theme: 'dark',
  })
  const result = await run({ op: 'settings' })
  assert.equal(result.config, config)
  assert.equal(result.name, bigName)
  assert.equal(result.text, undefined)
  await assert.rejects(run({ op: 'more', id: 'never' }), /expired/)
  await assert.rejects(run({ op: 'unknown', config, binding }), /Unknown/)
})
test('Secret handoffs omit evidence and unrecognized CRD conditions remain renderable', () => {
  const obj = {
    kind: 'Secret',
    status: { conditions: { unknown: true } },
    metadata: { uid: 'first' },
  }
  assert.doesNotThrow(() => health(obj))
  const prompt = handoff(
    obj,
    { name: 'key', kind: 'secrets', namespace: 'ns', context: 'prod' },
    'secret-token',
    'What uses this?',
  )
  assert.ok(!prompt.includes('secret-token'))
  assert.ok(prompt.includes('first'))
})

test('six busy reads and two watches do not queue a handoff or a stop', async (t) => {
  const sent = [],
    release = []
  globalThis.orca = {
    plugin: {
      request: async (_, a) => {
        sent.push(a.op)
        if (['list', 'watch'].includes(a.op))
          await new Promise((done) => release.push(done))
        return true
      },
    },
  }
  t.after(() => delete globalThis.orca)
  const pending = Array.from({ length: 9 }, () => run({ op: 'list' }))
  pending.push(run({ op: 'watch' }), run({ op: 'watch' }))
  assert.equal(sent.length, 8)
  await run({ op: 'send' })
  await run({ op: 'stopWatch' })
  assert.deepEqual(sent.slice(-2), ['send', 'stopWatch'])
  release.splice(0).forEach((done) => done())
  await new Promise((resolve) => setImmediate(resolve))
  release.splice(0).forEach((done) => done())
  await Promise.all(pending)
  assert.equal(sent.filter((op) => op === 'list').length, 9)
})

test('changing only the MCP focus keeps Orca navigation and the status bar quiet', async (t) => {
  let handler
  const effects = [],
    selections = []
  activate(
    {
      panels: { handle: (_, fn) => (handler = fn) },
      host: {
        async call(op) {
          effects.push(op)
        },
      },
    },
    async (a) => selections.push(a.focus),
  )
  t.after(deactivate)
  const config = fileURLToPath(import.meta.url)
  const binding = await configStamp(config)
  for (const pod of ['api-1', 'api-2', 'api-3']) {
    const response = await handler({
      op: 'save',
      config,
      binding,
      context: 'test',
      namespace: 'demo',
      kind: 'pods',
      name: 'api',
      focus: { pod },
    })
    assert.equal(response.packed, 'true')
  }
  assert.equal(selections.length, 3)
  assert.deepEqual(effects, ['storage.set', 'statusBar.update'])
})
