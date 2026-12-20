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
