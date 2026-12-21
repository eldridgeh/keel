import Ajv from 'ajv'
import { featureTools } from '../src/features.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createConnection } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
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
    const oldKube = process.env.KUBECONFIG
    process.env.KUBECONFIG = cfg
    t.after(() => {
      if (oldKube === undefined) delete process.env.KUBECONFIG
      else process.env.KUBECONFIG = oldKube
    })

    const reviews = []
    let requests = 0
    const endpoint = createServer(async (req, res) => {
      requests++
      const path = req.url.split('?')[0]
      if (path.startsWith('/apis/authorization.k8s.io/v1/')) {
        let body = ''
        for await (const chunk of req) body += chunk
        reviews.push(JSON.parse(body))
        res.end(
          JSON.stringify({ status: { allowed: true, reason: 'test fixture' } }),
        )
        return
      }
      const json = {
        '/api/v1/services': { items: [] },
        '/api/v1/nodes': { items: [] },
        '/api/v1/pods': { items: [] },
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
          { name: 'other', context: { cluster: 'demo', user: 'admin' } },
          {
            name: 'sample',
            context: { cluster: 'demo', namespace: 'cart', user: 'test' },
          },
        ],
        users: [
          { name: 'admin', user: { token: 'synthetic' } },
          { name: 'test', user: { token: 'fake-test-token' } },
        ],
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
    const bindingFor = async (config) =>
      JSON.parse((await panel({ op: 'contexts', config })).packed).binding
    const binding = await bindingFor('')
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
          binding,
          view: 'Timeline',
          viewNamespace: 'cart',
          ...scope,
          uid: 'p-1',
          theme: 'dark',
          ns: 'cart',
          config: '',
          focus: {
            pod: 'frontend',
            podUid: 'p-1',
            container: 'sidecar',
            previous: true,
            credentials: 'omit',
            logs: 'omit',
          },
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
        env: {
          HOME: home,
          KUBECONFIG: join(home, 'wrong file'),
          PATH: join(home, 'empty'),
        },
      }),
    )
    const list = await client.listTools()
    const byName = new Map(list.tools.map((t) => [t.name, t]))
    assert.equal(byName.size, list.tools.length)
    const ajv = new Ajv({ strict: false })
    for (const t of list.tools) {
      assert.match(t.name, /^keel_[a-z0-9_]+$/)
      ajv.compile(t.inputSchema)
      assert.ok(!Object.hasOwn(t.inputSchema.properties, 'config'))
    }
    for (const [op, , required, , write] of featureTools) {
      const tool = byName.get(
        'keel_' +
          op
            .replaceAll('.', '_')
            .replace(/[A-Z]/g, (c) => '_' + c.toLowerCase()),
      )
      assert.ok(tool, op)
      assert.equal(tool.annotations.readOnlyHint, !write)
      assert.deepEqual(tool.inputSchema.required, required)
    }
    assert.ok(list.tools.find((t) => t.name === 'keel_exec'))
    assert.ok(list.tools.find((t) => t.name === 'keel_rollback'))
    const call = async (name, params = {}) => {
      const result = await client.callTool({ name, arguments: params })
      assert.ok(!result.isError, result.content[0].text)
      assert.ok(!result.content[0].text.includes('fake-test-token'))
      return JSON.parse(result.content[0].text)
    }
    const current = await call('keel_selection')
    assert.equal(current.uid, 'p-1')
    assert.equal(current.config, undefined)
    assert.deepEqual(current.focus, {
      pod: 'frontend',
      podUid: 'p-1',
      container: 'sidecar',
      previous: true,
    })
    for (const name of ['preview', 'install', 'status', 'verify'])
      assert.ok(byName.has('keel_pipeline_' + name))
    assert.equal(
      await call('keel_pipeline_status', {
        context: 'sample',
        namespace: 'cart',
      }),
      null,
    )
    assert.deepEqual(
      (
        await call('keel_list', {
          context: 'sample',
          namespace: '',
          kind: 'pods',
          pageSize: 25,
        })
      ).items,
      [],
    )

    assert.equal((await call('keel_selection')).view, 'Timeline')
    assert.equal((await call('keel_contexts')).current, 'sample')
    assert.equal((await call('keel_get', scope)).metadata.uid, 'p-1')
    const { context } = scope
    const review = { ...scope, verb: 'get', subresource: 'log' }
    assert.equal((await call('keel_access_check', review)).allowed, true)
    assert.equal(reviews[0].kind, 'SelfSubjectAccessReview')
    assert.equal(reviews[0].spec.resourceAttributes.subresource, 'log')
    await call('keel_access_check', {
      ...review,
      subject: 'system:serviceaccount:cart:bot',
    })
    assert.ok(reviews[1].spec.groups.includes('system:serviceaccounts:cart'))
    assert.equal(
      (await call('keel_telemetry_discover', { context })).sources.length,
      9,
    )
    const catalog = await call('keel_monitor_catalog', { context })
    assert.equal(catalog.components.filter((x) => x.chart).length, 8)
    assert.deepEqual((await call('keel_fleet_summary', { context })).nodes, [])
    const worker = JSON.parse(
      (await panel({ op: 'monitor.catalog', config: cfg, context, binding }))
        .packed,
    )
    assert.deepEqual(worker, catalog)
    const extra = await client.callTool({
      name: 'keel_monitor_catalog',
      arguments: { context, config: '/other' },
    })
    assert.equal(extra.isError, true)
    const invalid = await client.callTool({
      name: 'keel_delete',
      arguments: { ...scope, context: '' },
    })
    assert.equal(invalid.isError, true)
    // Test the bundled stdio entry against two identities in the same file.
    assert.deepEqual(
      (await call('keel_contexts')).contexts.map((c) => c.name),
      ['sample'],
    )
    const before = requests
    const other = { ...scope, context: 'other' }
    const remote = { context: 'other', namespace: 'cart' }
    for (const [name, args] of [
      ['keel_get', other],
      ['keel_delete', other],
      ['keel_releases', remote],
      ['keel_monitor_catalog', { context: 'other' }],
      [
        'keel_exec',
        { ...remote, name: 'frontend', container: 'sidecar', argv: ['true'] },
      ],
      ['keel_forward', { ...other, remote: 8080 }],
    ]) {
      const rejected = await client.callTool({ name, arguments: args })
      assert.equal(rejected.isError, true, name)
      assert.match(rejected.content[0].text, /exact context selected/, name)
    }
    assert.equal(requests, before)
    const select = (context, extra = {}) =>
      panel({ op: 'save', ...scope, context, binding, config: '', ...extra })
    const forward = await call('keel_forward', { ...scope, remote: 8080 })
    assert.ok(forward > 0)
    await select('other')
    assert.equal(
      (await client.callTool({ name: 'keel_get', arguments: other })).isError,
      true,
    )
    await select('sample')
    assert.equal(
      (await client.callTool({ name: 'keel_get', arguments: scope })).isError,
      true,
    )
    await delay(1500)
    const socket = createConnection(forward, '127.0.0.1')
    await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' })
    await select('other')
    assert.equal((await call('keel_selection')).context, 'other')
    assert.equal((await call('keel_contexts')).current, 'other')
    assert.equal((await call('keel_get', other)).metadata.uid, 'p-1')
    await select('sample', { loading: true })
    assert.equal((await call('keel_selection')).loading, true)
    assert.equal(
      (await client.callTool({ name: 'keel_get', arguments: scope })).isError,
      true,
    )
    await select('sample')
    await call('keel_selection')
    await select('')
    assert.equal(
      (await client.callTool({ name: 'keel_get', arguments: scope })).isError,
      true,
    )
    const replacement = join(home, 'new kubeconfig')
    await writeFile(replacement, await readFile(cfg))
    const next = await bindingFor(replacement)
    await panel({
      op: 'save',
      ...scope,
      config: replacement,
      ns: 'cart',
      binding: next,
    })
    let blocked = await client.callTool({ name: 'keel_get', arguments: scope })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /keel_selection/)
    await call('keel_selection')
    assert.equal((await call('keel_get', scope)).metadata.uid, 'p-1')
    await writeFile(replacement, (await readFile(cfg, 'utf8')) + ' ')
    blocked = await client.callTool({ name: 'keel_get', arguments: scope })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /Kubeconfig changed/)
    const stale = await panel({
      op: 'save',
      ...scope,
      config: replacement,
      binding: next,
    })
    assert.equal(stale.changed, true)
    assert.equal(
      (await client.callTool({ name: 'keel_selection', arguments: {} }))
        .isError,
      true,
    )
    await panel({
      op: 'save',
      ...scope,
      config: replacement,
      binding: await bindingFor(replacement),
      kind: 'nodes',
      name: 'node-a',
      ns: '',
      stale: true,
    })
    const node = await call('keel_selection')
    assert.equal(node.namespace, '')
    assert.equal(node.stale, true)
    const denied = await client.callTool({ name: 'keel_get', arguments: scope })
    assert.equal(denied.isError, true)
    assert.match(denied.content[0].text, /stale/)
  },
)
