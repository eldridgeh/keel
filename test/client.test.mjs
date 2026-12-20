import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile, readFile, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'
import {
  api,
  contexts,
  openConfig,
  withBinding,
  withPinnedConfig,
  kube,
  pathFor,
  resource,
  resources,
} from '../src/client.mjs'

async function fixture(t, handler) {
  const root = await mkdtemp(join(tmpdir(), 'keel-client-'))
  const server = createServer(handler)
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await rm(root, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const one = join(root, 'first')
  const other = join(root, 'other')
  const two = join(other, 'second')
  await mkdir(other)
  await writeFile(join(other, 'bearer'), 'from-file\n')
  await writeFile(
    one,
    JSON.stringify({
      clusters: [
        {
          name: 'test',
          cluster: {
            server: 'http://127.0.0.1:' + server.address().port + '/proxy/',
          },
        },
      ],
      users: [{ name: 'first', user: { token: 'inline' } }],
      contexts: [{ name: 'dev', context: { cluster: 'test', user: 'first' } }],
      'current-context': 'dev',
    }),
  )
  await writeFile(
    two,
    `apiVersion: v1
kind: Config
current-context: qa
contexts:
- name: qa
  context:
    cluster: test
    user: second
    namespace: sandbox
- name: dev
  context:
    cluster: ignored
users:
- name: second
  user:
    tokenFile: bearer
- name: first
  user:
    token: ignored
`,
  )
  return { config: [one, two].join(delimiter) }
}

test('merged contexts use the first definition and resolve each relative credential file', async (t) => {
  const a = await fixture(t, async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.end(
      JSON.stringify({
        auth: req.headers.authorization,
        url: req.url,
        content: req.headers['content-type'],
        body,
      }),
    )
  })
  assert.deepEqual(await contexts(a.config), {
    current: 'dev',
    contexts: [
      { name: 'dev', cluster: 'test', namespace: 'default' },
      { name: 'qa', cluster: 'test', namespace: 'sandbox' },
    ],
  })
  const qa = { ...a, context: 'qa' }
  const [devResult, qaResult] = await Promise.all([
    api(a, '/api/v1?x=1'),
    api(qa, '/patch', {
      method: 'PATCH',
      body: { type: 'Example' },
      headers: { 'Content-Type': 'application/apply-patch+yaml' },
    }),
  ])
  assert.equal(devResult.url, '/proxy/api/v1?x=1')
  assert.equal(devResult.auth, 'Bearer inline')
  assert.equal(qaResult.auth, 'Bearer from-file')
  assert.equal(qaResult.content, 'application/apply-patch+yaml')
  assert.equal(qaResult.body, '{"type":"Example"}')
  assert.equal((await kube(a)).getCurrentContext(), 'dev')
  await assert.rejects(kube({ ...a, context: 'unknown' }), /context/)
})

test('aggregated discovery coalesces requests, filters subresources and resolves exact API versions', async (t) => {
  const seen = []
  const resourceEntry = {
    resource: 'widgets',
    scope: 'Namespaced',
    verbs: ['list'],
    responseKind: { kind: 'Widget' },
  }
  const a = await fixture(t, (req, res) => {
    seen.push(req.url)
    if (req.url === '/proxy/apis/example.dev/v1beta1')
      return res.end(
        JSON.stringify({
          resources: [
            {
              kind: 'Widget',
              name: 'widgets',
              namespaced: true,
              verbs: ['list'],
            },
          ],
        }),
      )
    const core = req.url === '/proxy/api'
    res.end(
      JSON.stringify({
        items: [
          {
            metadata: { name: core ? '' : 'example.dev' },
            versions: [
              {
                version: 'v1',
                resources: core
                  ? [
                      {
                        resource: 'nodes',
                        scope: 'Cluster',
                        verbs: ['list'],
                        responseKind: { kind: 'Node' },
                      },
                      {
                        resource: 'pods/log',
                        verbs: ['get'],
                        responseKind: { kind: 'Pod' },
                      },
                    ]
                  : [resourceEntry],
              },
            ],
          },
        ],
      }),
    )
  })
  const [items, widget] = await Promise.all([
    resources(a),
    resource({ ...a, kind: 'widgets.example.dev' }),
  ])
  assert.equal(items.length, 2)
  assert.equal(seen.length, 2)
  assert.equal(
    pathFor(widget, 'site', 'web'),
    '/apis/example.dev/v1/namespaces/site/widgets/web',
  )
  assert.equal(pathFor(widget), '/apis/example.dev/v1/widgets')
  assert.equal(pathFor(items[0], 'site', 'worker'), '/api/v1/nodes/worker')
  assert.throws(() => pathFor(widget, '', 'web'), /namespace/)
  const exact = await resource({
    ...a,
    kind: 'Widget',
    apiVersion: 'example.dev/v1beta1',
  })
  assert.equal(exact.apiVersion, 'example.dev/v1beta1')
})

test('API requests preserve Kubernetes status, stream cancellation and text content', async (t) => {
  const a = await fixture(t, (req, res) => {
    if (req.url === '/proxy/forbidden') {
      res.statusCode = 403
      return res.end(JSON.stringify({ message: 'access denied' }))
    }
    if (req.url === '/proxy/stream') return res.write('log entry')
    res.end('a plain response')
  })
  await assert.rejects(
    api(a, '/forbidden'),
    (e) => e.statusCode === 403 && /access denied/.test(e.message),
  )
  assert.equal(await api(a, '/text', { text: true }), 'a plain response')
  const ctrl = new AbortController()
  const stream = await api(a, '/stream', { stream: true, signal: ctrl.signal })
  const first = await stream[Symbol.asyncIterator]().next()
  assert.equal(first.value.toString(), 'log entry')
  ctrl.abort()
  await once(stream, 'close').catch(() => {})
  assert.ok(stream.destroyed)
})

test('the SDK shares one asynchronous credential helper across concurrent requests', async (t) => {
  const a = await fixture(t, (req, res) =>
    res.end(JSON.stringify(req.headers.authorization)),
  )
  const extra = a.config.split(delimiter)[0] + '-exec'
  const command = process.execPath
  const script =
    'setTimeout(()=>console.log(JSON.stringify({status:{token:"fixture-"+process.pid}})),25)'
  await writeFile(
    extra,
    JSON.stringify({
      users: [
        {
          name: 'provider',
          user: {
            exec: {
              apiVersion: 'client.authentication.k8s.io/v1',
              command,
              args: ['-e', script],
              interactiveMode: 'Never',
            },
          },
        },
      ],
      contexts: [
        { name: 'provider', context: { cluster: 'test', user: 'provider' } },
      ],
    }),
  )
  const target = { config: a.config + delimiter + extra, context: 'provider' }
  const [one, two] = await Promise.all([
    api(target, '/api'),
    api(target, '/apis'),
  ])
  assert.match(one, /^Bearer fixture-\d+$/)
  assert.equal(one, two)
})

test('Helm receives a private snapshot for each source file, including relative credentials, and removes it on failure', async (t) => {
  const { config } = await fixture(t, (_, res) => res.end('{}'))
  const [one, two] = config.split(delimiter)
  const { binding } = await openConfig(config)
  let copies
  await withBinding(binding, async () => {
    await assert.rejects(
      withPinnedConfig(config, async (pinned) => {
        copies = pinned.split(delimiter)
        assert.equal(copies.length, 2)
        if (process.platform !== 'win32')
          assert.equal((await stat(copies[0])).mode & 0o077, 0)
        const old = JSON.parse(await readFile(one, 'utf8'))
        await writeFile(one, '{}')
        assert.deepEqual(JSON.parse(await readFile(copies[0], 'utf8')), old)
        const second = JSON.parse(await readFile(copies[1], 'utf8'))
        assert.equal(second.users[0].user.tokenFile, join(two, '..', 'bearer'))
        throw Error('Helm fixture stopped')
      }),
      /Helm fixture stopped/,
    )
    await assert.rejects(
      withPinnedConfig(config, () => assert.fail('must not run')),
      /Kubeconfig changed/,
    )
  })
  for (const path of copies)
    await assert.rejects(stat(path), { code: 'ENOENT' })
})
