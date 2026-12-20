import test from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import start, { deactivate } from '../runtime/worker.mjs'

test(
  'the installed MCP command shares the selected config, lists tools and reads a pod without an external Node or Kubernetes CLI',
  { skip: process.platform === 'win32', timeout: 15000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'keel mcp '))
    const old = process.env.HOME
    process.env.HOME = home
    const cfg = join(home, 'kube config')
    const endpoint = createServer((req, res) => {
      const path = req.url.split('?')[0]
      const json = {
        '/api': { kind: 'APIVersions', versions: ['v1'] },
        '/apis': { kind: 'APIGroupList', groups: [] },
        '/api/v1': {
          kind: 'APIResourceList',
          groupVersion: 'v1',
          resources: [
            {
              kind: 'Pod',
              name: 'pods',
              namespaced: true,
              verbs: ['get', 'list'],
            },
          ],
        },
        '/api/v1/namespaces/cart/pods/frontend': {
          kind: 'Pod',
          apiVersion: 'v1',
          metadata: { name: 'frontend', uid: 'p-1', namespace: 'cart' },
        },
      }[path]
      if (!json) res.statusCode = 404
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(json || {}))
    })
    const client = new Client({ name: 'keel-test', version: '1.0.0' })
    t.after(async () => {
      await client.close()
      deactivate()
      endpoint.closeAllConnections()
      endpoint.close()
      if (old === undefined) delete process.env.HOME
      else process.env.HOME = old
      await rm(home, { force: true, recursive: true })
    })
    endpoint.listen(0, '127.0.0.1')
    await once(endpoint, 'listening')
    await writeFile(
      cfg,
      JSON.stringify({
        kind: 'Config',
        apiVersion: 'v1',
        'current-context': 'sample',
        clusters: [
          {
            name: 'demo',
            cluster: { server: 'http://127.0.0.1:' + endpoint.address().port },
          },
        ],
        contexts: [
          {
            name: 'sample',
            context: { cluster: 'demo', namespace: 'cart', user: 'test' },
          },
        ],
        users: [{ name: 'test', user: { token: 'fake-test-token' } }],
      }),
    )
    let panel
    await start({
      host: {
        call: async (op) =>
          op === 'storage.get' ? { value: null } : { ok: true },
      },
      panels: { handle: (name, fn) => (panel = fn) },
      log: console.error,
    })
    const scope = {
      context: 'sample',
      namespace: 'cart',
      kind: 'pods',
      name: 'frontend',
    }
    assert.equal(
      (
        await panel({
          op: 'save',
          ...scope,
          uid: 'p-1',
          theme: 'dark',
          ns: 'cart',
          config: cfg,
        })
      ).packed,
      'true',
    )
    const manifest = JSON.parse(
      await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'),
    )
    const { command, args } = manifest.contributes.mcpServers[0]
    // Only the host shell is reachable. The launcher obtains Orca's own runtime.
    await client.connect(
      new StdioClientTransport({
        command: '/bin/' + command,
        args,
        env: { HOME: home, PATH: join(home, 'empty') },
      }),
    )
    const list = await client.listTools()
    assert.ok(list.tools.find((t) => t.name === 'keel_exec'))
    assert.ok(list.tools.find((t) => t.name === 'keel_rollback'))
    const call = async (name, params = {}) => {
      const result = await client.callTool({ name, arguments: params })
      assert.ok(!result.isError, result.content[0].text)
      assert.ok(!result.content[0].text.includes('fake-test-token'))
      return JSON.parse(result.content[0].text)
    }
    assert.equal((await call('keel_selection')).uid, 'p-1')
    assert.equal((await call('keel_contexts')).current, 'sample')
    assert.equal((await call('keel_get', scope)).metadata.uid, 'p-1')
    const invalid = await client.callTool({
      name: 'keel_delete',
      arguments: { ...scope, context: '' },
    })
    assert.equal(invalid.isError, true)
  },
)
