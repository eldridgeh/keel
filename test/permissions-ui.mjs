// Exercise the shipped panel and worker. Two users share the same cluster,
// namespace and object so switching identities must invalidate the decision.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import start, { deactivate } from '../runtime/worker.mjs'

const home = await mkdtemp(join(tmpdir(), 'keel-permissions-'))
process.env.HOME = process.env.USERPROFILE = home
const config = join(home, 'config')
const users = ['viewer', 'scaler']
const target = {
  namespace: 'demo',
  group: 'apps',
  resource: 'deployments',
  name: 'orders',
}
const scale = { ...target, verb: 'patch', subresource: 'scale' }
const collection = '/apis/apps/v1/namespaces/demo/deployments'
const workload = {
  kind: 'Deployment',
  apiVersion: 'apps/v1',
  metadata: { name: 'orders', namespace: 'demo', uid: 'uid-orders' },
  spec: { replicas: 1 },
  status: { readyReplicas: 1 },
}
const discovery = (name, resource, kind, scope) => ({
  items: [
    {
      metadata: { name },
      versions: [
        {
          version: 'v1',
          resources: [
            {
              resource,
              responseKind: { kind },
              scope,
              verbs: ['get', 'list', 'watch', 'patch', 'delete'],
            },
          ],
        },
      ],
    },
  ],
})
const data = {
  '/api': discovery('', 'namespaces', 'Namespace', 'Cluster'),
  '/apis': discovery('apps', 'deployments', 'Deployment', 'Namespaced'),
  '/api/v1/namespaces': { items: [{ metadata: { name: 'demo' } }] },
  [collection]: { items: [workload], metadata: { resourceVersion: '1' } },
  [collection + '/orders']: workload,
}
const reviews = []
const writes = []
let revoked = false
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost')
  const user = req.headers.authorization?.replace(/^Bearer /, '')
  const reply = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (!users.includes(user)) return reply(401, {})
  if (req.method === 'GET') {
    if (url.searchParams.has('watch')) return res.write('\n')
    const row = data[url.pathname]
    return reply(row ? 200 : 404, row || {})
  }
  let body = ''
  for await (const part of req) body += part
  if (
    req.method === 'POST' &&
    url.pathname === '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews'
  ) {
    const review = JSON.parse(body)
    assert.equal(review.kind, 'SelfSubjectAccessReview')
    const attrs = review.spec.resourceAttributes
    reviews.push({ user, attrs })
    const allowed =
      (['get', 'list', 'watch'].includes(attrs.verb) &&
        attrs.resource !== 'secrets' &&
        !(
          revoked &&
          attrs.resource === 'deployments' &&
          attrs.verb === 'list'
        )) ||
      (!revoked &&
        user === 'scaler' &&
        Object.keys(scale).every((k) => scale[k] === attrs[k]))
    return reply(201, { status: { allowed } })
  }
  writes.push({
    user,
    method: req.method,
    path: url.pathname,
    body: JSON.parse(body || '{}'),
  })
  if (
    user === 'scaler' &&
    req.method === 'PATCH' &&
    url.pathname === collection + '/orders/scale'
  )
    return reply(200, {})
  reply(403, { message: 'Unexpected write' })
})
let worker, browser
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await writeFile(
    config,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': 'viewer',
      clusters: [
        {
          name: 'lab',
          cluster: { server: 'http://127.0.0.1:' + server.address().port },
        },
      ],
      contexts: users.map((name) => ({
        name,
        context: { cluster: 'lab', namespace: 'demo', user: name },
      })),
      users: users.map((name) => ({ name, user: { token: name } })),
    }),
  )
  await start({
    panels: { handle: (_, fn) => (worker = fn) },
    host: {
      call: async (op) =>
        op === 'storage.get' ? { value: { config } } : { ok: true },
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
  await page.clock.install()
  await page.goto(new URL('../panel.html', import.meta.url).href)
  const button = (name) => page.getByRole('button', { name, exact: true })
  const actions = async (context) => {
    await page.getByLabel('Cluster context').selectOption(context)
    await page.getByRole('heading', { name: 'orders', exact: true }).waitFor()
    await button('Resource actions').click()
    await button('Scale replicas').waitFor()
  }
  const denied = async (name, verb) => {
    const control = button(name)
    await control.hover()
    const tip = page.getByRole('tooltip').filter({ hasText: verb })
    await tip.waitFor()
    assert.equal(await control.isDisabled(), true, name)
    await control.evaluate((el) => el.click())
    await page.mouse.move(0, 0)
    await tip.waitFor({ state: 'hidden' })
    await control.focus()
    await tip.waitFor()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Escape')
    await tip.waitFor({ state: 'hidden' })
    assert.equal(await control.isVisible(), true)
  }
  const reviewed = (user, expected) => {
    const match = reviews.find(
      (r) =>
        r.user === user &&
        r.attrs.resource === expected.resource &&
        r.attrs.verb === expected.verb &&
        r.attrs.subresource === expected.subresource,
    )
    assert.deepEqual(match?.attrs, expected)
  }
  await actions('viewer')
  await denied('Scale replicas', /patch/i)
  await denied('Restart rollout', /patch/i)
  await denied('Delete resource', /delete/i)
  for (const attrs of [
    scale,
    { ...target, verb: 'patch' },
    { ...target, verb: 'delete' },
  ])
    reviewed('viewer', attrs)
  assert.deepEqual(writes, [])
  await button('Close').click()
  await button('YAML').click()
  await denied('Edit', /patch/i)
  await button('Apply a manifest').click()
  await page.getByLabel('Manifest draft').fill(JSON.stringify(workload))
  await denied('Review diff', /patch/i)
  assert.equal(
    await page.getByLabel('Manifest draft').inputValue(),
    JSON.stringify(workload),
  )
  await button('Cancel').click()
  await button('Helm').click()
  await denied('Releases', /list secrets/i)
  await denied('Install', /secrets/i)
  assert.equal(await button('Repositories').isEnabled(), true)
  await button('Close').click()
  assert.equal(writes.length, 0)
  await actions('scaler')
  await denied('Restart rollout', /patch/i)
  await denied('Delete resource', /delete/i)
  await button('Scale replicas').click()
  await page.getByLabel('Desired replicas').fill('4')
  await button('Scale replicas').click()
  await page.getByLabel('Desired replicas').waitFor({ state: 'hidden' })
  reviewed('scaler', scale)
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0], {
    user: 'scaler',
    method: 'PATCH',
    path: collection + '/orders/scale',
    body: { metadata: { uid: 'uid-orders' }, spec: { replicas: 4 } },
  })
  // Change both the action grant and list grant with the dialog open.
  await button('Resource actions').click()
  await button('Scale replicas').click()
  const draft = page.getByLabel('Desired replicas')
  await draft.fill('7')
  revoked = true
  await page.clock.fastForward(61000)
  await denied('Scale replicas', /patch/i)
  await draft.press('Enter')
  assert.equal(await draft.inputValue(), '7')
  assert.equal(writes.length, 1)
  await button('Close').click()
  await page.getByText(/Missing permission to list deployments/).waitFor()
  revoked = false
  await actions('viewer')
  await denied('Scale replicas', /patch/i)
  assert.equal(writes.length, 1)
  assert.deepEqual(errors, [])
  console.log(
    'Passed read-only tooltips, subresource-only scaling and context isolation.',
  )
} finally {
  await browser?.close()
  deactivate()
  server.closeAllConnections()
  server.close()
  await rm(home, { recursive: true, force: true })
}
