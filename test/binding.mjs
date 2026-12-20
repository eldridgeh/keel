// Run the packaged UI and worker with two independent loopback API servers.
// Both clusters expose the same context and namespace in the same file.
import { chromium } from 'playwright-core'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import start, { deactivate } from '../runtime/worker.mjs'

const home = await mkdtemp(join(tmpdir(), 'keel-panel-'))
process.env.HOME = process.env.USERPROFILE = home
const config = join(home, 'config')
const requests = []
const watches = new Set()
const reviews = '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews'
const observation = (r) =>
  r.method === 'GET' || (r.method === 'POST' && r.path === reviews)
const servers = ['red', 'blue'].map((name) =>
  createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost')
    requests.push({ name, method: req.method, path: url.pathname })
    if (req.method === 'POST' && url.pathname === reviews) {
      req.resume()
      res.writeHead(201, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ status: { allowed: true } }))
      return
    }
    const group = { groupVersion: 'apps/v1', version: 'v1' }
    const resource = (kind, name) => ({
      kind,
      name,
      namespaced: kind !== 'Namespace',
      verbs: ['get', 'list', 'watch'],
    })
    const deploy = {
      kind: 'Deployment',
      apiVersion: 'apps/v1',
      metadata: { name, uid: 'id-' + name, namespace: 'demo' },
      spec: { replicas: 1 },
      status: { readyReplicas: 1 },
    }
    const payload = {
      '/api': { kind: 'APIVersions', versions: ['v1'] },
      '/apis': {
        kind: 'APIGroupList',
        groups: [{ name: 'apps', versions: [group], preferredVersion: group }],
      },
      '/api/v1': {
        kind: 'APIResourceList',
        groupVersion: 'v1',
        resources: [resource('Namespace', 'namespaces')],
      },
      '/apis/apps/v1': {
        kind: 'APIResourceList',
        groupVersion: 'apps/v1',
        resources: [resource('Deployment', 'deployments')],
      },
      '/api/v1/namespaces': { items: [{ metadata: { name: 'demo' } }] },
      '/apis/apps/v1/namespaces/demo/deployments': {
        items: [deploy],
        metadata: { resourceVersion: '1' },
      },
    }[url.pathname]
    res.setHeader('Content-Type', 'application/json')
    if (url.searchParams.has('watch')) {
      watches.add(res)
      res.once('close', () => watches.delete(res))
      res.write('\n')
      return
    }
    if (!payload) res.statusCode = 404
    res.end(JSON.stringify(payload || {}))
  }),
)
async function pointTo(server) {
  const text = JSON.stringify({
    apiVersion: 'v1',
    kind: 'Config',
    'current-context': 'dev',
    clusters: [
      {
        name: 'lab',
        cluster: { server: 'http://127.0.0.1:' + server.address().port },
      },
    ],
    contexts: [
      {
        name: 'dev',
        context: { cluster: 'lab', user: 'user', namespace: 'demo' },
      },
    ],
    users: [{ name: 'user', user: { token: 'fixture' } }],
  })
  await writeFile(config + '.tmp', text)
  await rename(config + '.tmp', config)
}

let stored = { config },
  worker,
  browser
try {
  for (const s of servers) {
    s.listen(0, '127.0.0.1')
    await once(s, 'listening')
  }
  await pointTo(servers[0])
  await start({
    panels: { handle: (_, fn) => (worker = fn) },
    host: {
      call: async (op, args) => {
        if (op === 'storage.get') return { value: stored }
        if (op === 'storage.set') stored = args.value
        return { ok: true }
      },
    },
    log: console.error,
  })
  browser = await chromium.launch({
    executablePath: process.env.CHROMIUM,
    args: ['--disable-gpu'],
  })
  const page = await browser.newPage({ reducedMotion: 'reduce' })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.exposeFunction('requestKeel', worker)
  await page.addInitScript(() => {
    globalThis.orca = { plugin: { request: (_, a) => requestKeel(a) } }
  })
  await page.goto(new URL('../panel.html', import.meta.url).href)
  const click = (name) =>
    page.getByRole('button', { name, exact: true }).first().click()
  await page.getByRole('heading', { name: 'red', exact: true }).waitFor()
  await click('Resource actions')
  await click('Scale replicas')
  await page.getByLabel('Desired replicas').fill('4')
  const stale = { ...stored }
  assert.ok(stale.binding)
  const before = watches.size
  const abort = new AbortController()
  const read = worker(
    { ...stale, op: 'watch', session: 'disposed', resourceVersion: '1' },
    { signal: abort.signal },
  )
  const waitForWatches = async (count) => {
    for (let i = 0; i < 100 && watches.size !== count; i++)
      await new Promise((resolve) => setTimeout(resolve, 15))
    assert.equal(watches.size, count)
  }
  await waitForWatches(before + 1)
  abort.abort()
  await waitForWatches(before)
  await read
  await pointTo(servers[1])
  await click('Scale replicas')
  await page
    .getByRole('alert')
    .filter({ hasText: 'Kubeconfig changed' })
    .waitFor()
  assert.equal(await page.getByLabel('Desired replicas').inputValue(), '4')
  assert.equal((await worker({ ...stale, op: 'get' })).changed, true)
  assert.equal((await worker({ ...stale, op: 'save' })).changed, true)
  assert.equal((await worker({ ...stale, op: 'contexts' })).changed, true)
  assert.equal(
    (
      await worker({
        ...stale,
        op: 'watch',
        session: 'old',
        resourceVersion: '1',
      })
    ).changed,
    true,
  )
  assert.equal(
    requests.some((r) => r.name === 'blue' || !observation(r)),
    false,
  )
  await click('Dismiss')
  await click('Close')
  await click('Reconnect')
  await click('Load contexts')
  await page.getByRole('heading', { name: 'blue', exact: true }).waitFor()
  assert.equal(
    (await worker({ ...stale, op: 'scale', replicas: 4 })).changed,
    true,
  )
  assert.ok(requests.some((r) => r.name === 'blue'))
  assert.ok(requests.every(observation))
  assert.deepEqual(errors, [])
  console.log(
    'Passed bundled panel retarget, stale read/write rejection, draft preservation and explicit reconnect.',
  )
} finally {
  await browser?.close()
  deactivate()
  for (const s of servers) {
    s.closeAllConnections()
    s.close()
  }
  await rm(home, { recursive: true, force: true })
}
