// Exercise the bundled Kubernetes client against a temporary loopback API.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parse } from 'yaml'
import { importConfig } from '../src/import.mjs'
import { closeStreams, cluster } from '../src/cluster.mjs'

function discovery(groupVersion, names) {
  return {
    kind: 'APIResourceList',
    apiVersion: 'v1',
    groupVersion,
    resources: Object.entries(names).map(([name, kind]) => ({
      name,
      kind,
      namespaced: name !== 'namespaces',
      verbs: ['get', 'list'],
      singularName: name.slice(0, -1),
    })),
  }
}

test(
  'SDK discovers custom resources, scopes requests, scales and shares an open log stream',
  { timeout: 15000 },
  async (t) => {
    const home = await mkdtemp(join(tmpdir(), 'keel-sdk-'))
    const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
    const prevHome = process.env[homeKey]
    process.env[homeKey] = home
    t.after(async () => {
      if (prevHome === undefined) delete process.env[homeKey]
      else process.env[homeKey] = prevHome
      await rm(home, { force: true, recursive: true })
    })
    const groups = ['apps/v1', 'tekton.dev/v1', 'metrics.k8s.io/v1beta1'].map(
      (groupVersion) => {
        const [name, version] = groupVersion.split('/')
        return {
          name,
          versions: [{ groupVersion, version }],
          preferredVersion: { groupVersion, version },
        }
      },
    )
    const pod = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name: 'api', namespace: 'shop', uid: 'pod-1' },
      spec: { containers: [{ name: 'app', image: 'test' }] },
      status: { phase: 'Running' },
    }
    const run = {
      apiVersion: 'tekton.dev/v1',
      kind: 'PipelineRun',
      metadata: { name: 'checkout-build', namespace: 'shop', uid: 'run-1' },
    }
    const list = (apiVersion, kind, items) => ({
      apiVersion,
      kind: kind + 'List',
      metadata: { resourceVersion: '1' },
      items,
    })
    const data = {
      '/api': { kind: 'APIVersions', versions: ['v1'] },
      '/apis': { kind: 'APIGroupList', groups },
      '/api/v1': discovery('v1', {
        pods: 'Pod',
        namespaces: 'Namespace',
        events: 'Event',
      }),
      '/apis/metrics.k8s.io/v1beta1': discovery('metrics.k8s.io/v1beta1', {
        pods: 'PodMetrics',
      }),
      '/apis/metrics.k8s.io/v1beta1/namespaces/shop/pods/api': {
        metadata: pod.metadata,
        containers: [],
      },
      '/apis/apps/v1': discovery('apps/v1', { deployments: 'Deployment' }),
      '/apis/tekton.dev/v1': discovery('tekton.dev/v1', {
        pipelineruns: 'PipelineRun',
      }),
      '/api/v1/namespaces': list('v1', 'Namespace', [
        { metadata: { name: 'shop' } },
      ]),
      '/api/v1/namespaces/shop/pods': list('v1', 'Pod', [pod]),
      '/api/v1/namespaces/shop/pods/api': pod,
      '/api/v1/namespaces/shop/events': list('v1', 'Event', []),
      '/apis/tekton.dev/v1/pipelineruns': list('tekton.dev/v1', 'PipelineRun', [
        run,
      ]),
      '/apis/tekton.dev/v1/namespaces/shop/pipelineruns/checkout-build': run,
    }
    let watched,
      follow,
      opened = 0,
      patch
    const queries = new Map()
    const server = createServer(async (req, res) => {
      const { pathname, searchParams } = new URL(req.url, 'http://127.0.0.1')
      queries.set(pathname, searchParams)
      if (searchParams.get('watch')) {
        if (searchParams.get('resourceVersion') === 'old') {
          res.statusCode = 410
          return res.end(JSON.stringify({ message: 'Expired' }))
        }
        watched = res
        const change = (type, resourceVersion) =>
          JSON.stringify({
            type,
            object: { ...pod, metadata: { ...pod.metadata, resourceVersion } },
          }) + '\n'
        res.write(
          change('ADDED', '2') +
            change('MODIFIED', '3') +
            change('BOOKMARK', '4'),
        )
        return
      }
      if (searchParams.get('limit') === '1') {
        const next = searchParams.get('continue') === 'token+1'
        const item = {
          ...pod,
          metadata: { ...pod.metadata, managedFields: [{}] },
          kind: 'Secret',
          data: { password: 'redacted' },
        }
        return res.end(
          JSON.stringify({
            items: next ? [] : [item],
            metadata: {
              continue: next ? '' : 'token+1',
              remainingItemCount: next ? 0 : 1,
              resourceVersion: '1',
            },
          }),
        )
      }

      if (pathname === '/api/v1/namespaces/shop/pods/api/log') {
        res.setHeader('Content-Type', 'text/plain')
        if (searchParams.get('follow') !== 'true') return res.end('previous\n')
        follow = res
        opened++
        res.write('first\n')
        return
      }
      res.setHeader('Content-Type', 'application/json')
      if (
        pathname ===
          '/apis/apps/v1/namespaces/shop/deployments/checkout/scale' &&
        req.method === 'PATCH'
      ) {
        let body = ''
        for await (const chunk of req) body += chunk
        patch = { type: req.headers['content-type'], body }
        return res.end(
          JSON.stringify({
            apiVersion: 'autoscaling/v1',
            kind: 'Scale',
            metadata: { name: 'checkout', namespace: 'shop' },
            spec: { replicas: 4 },
          }),
        )
      }
      if (!data[pathname]) res.statusCode = 404
      res.end(
        JSON.stringify(
          data[pathname] || {
            kind: 'Status',
            message: 'Unexpected path ' + pathname,
            code: 404,
          },
        ),
      )
    })
    t.after(() => {
      closeStreams()
      server.close()
      server.closeAllConnections()
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const imported = await importConfig(
      JSON.stringify({
        apiVersion: 'v1',
        kind: 'Config',
        'current-context': 'demo',
        clusters: [
          {
            name: 'loopback',
            cluster: {
              server: 'http://127.0.0.1:' + server.address().port,
              'insecure-skip-tls-verify': true,
            },
          },
        ],
        contexts: [
          {
            name: 'demo',
            context: { cluster: 'loopback', namespace: 'shop', user: 'tester' },
          },
        ],
        users: [{ name: 'tester', user: { token: 'loopback-fixture' } }],
      }),
    )
    assert.equal(imported.current, 'demo')
    if (process.platform !== 'win32')
      assert.equal((await stat(imported.config)).mode & 0o077, 0)
    await assert.rejects(
      importConfig('apiVersion: v1\nkind: Config\n'),
      /Cannot load/,
    )
    assert.equal((await readdir(join(home, '.kube', 'keel'))).length, 1)
    const request = (op, extra = {}) =>
      cluster({
        config: imported.config,
        context: 'demo',
        namespace: 'shop',
        op,
        kind: 'pods',
        name: 'api',
        container: 'app',
        session: 'test',
        ...extra,
      })
    assert.equal((await request('contexts')).contexts[0].namespace, 'shop')
    assert.deepEqual(await request('namespaces'), ['shop'])
    const kind = 'pipelineruns.tekton.dev'
    assert.ok(
      (await request('resources')).some(
        (r) => r.resource === kind && r.namespaced,
      ),
    )
    const selector = 'job in (deploy,verify)'
    assert.deepEqual(await request('list', { kind, namespace: '', selector }), [
      run,
    ])
    assert.equal(
      queries.get('/apis/tekton.dev/v1/pipelineruns').get('labelSelector'),
      selector,
    )
    assert.deepEqual(
      await request('get', { kind, name: 'checkout-build' }),
      run,
    )
    assert.deepEqual(await request('list'), [pod])
    const params = {
      pageSize: 1,
      forDisplay: true,
      fieldSelector: 'spec.nodeName=a',
    }
    const first = await request('list', params)
    assert.equal(first.items.length, 1)
    assert.equal(first.remaining, 1)
    assert.equal(first.items[0].data, undefined)
    assert.equal(first.items[0].metadata.managedFields, undefined)
    assert.equal(
      queries.get('/api/v1/namespaces/shop/pods').get('fieldSelector'),
      params.fieldSelector,
    )
    const second = await request('list', {
      ...params,
      continueToken: first.continueToken,
    })
    assert.equal(second.continueToken, '')
    assert.equal(second.items.length, 0)
    const watch = await request('watch', {
      resourceVersion: first.resourceVersion,
    })
    assert.equal(watch.resourceVersion, '4')
    assert.equal(watch.events.length, 1)
    assert.equal(watch.events[0].type, 'MODIFIED')
    assert.equal(
      queries.get('/api/v1/namespaces/shop/pods').get('resourceVersion'),
      '1',
    )
    const resumed = request('watch', { resourceVersion: watch.resourceVersion })
    watched.end(
      JSON.stringify({
        type: 'DELETED',
        object: { ...pod, metadata: { ...pod.metadata, resourceVersion: '5' } },
      }) + '\n',
    )
    const last = await resumed
    assert.equal(last.events[0].type, 'DELETED')
    assert.equal(last.reconnect, true)
    assert.equal(
      (await request('watch', { resourceVersion: 'old' })).reset,
      true,
    )
    assert.equal(
      (await request('metrics', { podName: 'api' }))[0].metadata.name,
      'api',
    )
    await assert.rejects(request('logs', { uid: 'old-pod' }), /replaced/)

    assert.deepEqual(await request('get'), pod)
    assert.equal(parse(await request('yaml')).metadata.name, 'api')
    await request('events', { uid: 'pod-1' })
    assert.equal(
      queries.get('/api/v1/namespaces/shop/events').get('fieldSelector'),
      'involvedObject.uid=pod-1',
    )
    await request('scale', {
      kind: 'deployments.apps',
      name: 'checkout',
      replicas: 4,
    })
    assert.match(patch.type, /^application\/merge-patch\+json/)
    assert.deepEqual(JSON.parse(patch.body), { spec: { replicas: 4 } })
    const logsPath = '/api/v1/namespaces/shop/pods/api/log'
    assert.equal(
      (await request('logs', { previous: true, tail: 20 })).trim(),
      'previous',
    )
    assert.equal(queries.get(logsPath).get('previous'), 'true')
    assert.equal(queries.get(logsPath).get('tailLines'), '20')
    async function waitFor(text) {
      for (let i = 0; i < 100; i++) {
        if ((await request('followLogs')).trimEnd() === text) return
        await sleep(40)
      }
      assert.fail('No log snapshot ' + text)
    }
    await waitFor('first')
    follow.write('second\n')
    await waitFor('first\nsecond')
    assert.equal(opened, 1)
    assert.equal(queries.get(logsPath).get('container'), 'app')
  },
)
