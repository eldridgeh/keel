import assert from 'node:assert/strict'
import test from 'node:test'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { topology } from '../src/topology.mjs'

const ns = 'shop'
const snap = 'snapshot.storage.k8s.io'
const gateway = 'gateway.networking.k8s.io'
const metadata = (name, more = {}) => ({
  name,
  namespace: ns,
  uid: name,
  ...more,
})
const pod = {
  metadata: metadata('api-1', { labels: { app: 'api' } }),
  spec: {
    nodeName: 'node1',
    volumes: [{ name: 'store', persistentVolumeClaim: { claimName: 'cache' } }],
  },
}
const claim = {
  metadata: metadata('cache', { resourceVersion: '17' }),
  spec: {
    resources: { requests: { storage: '1Gi' } },
    storageClassName: 'ssd',
    volumeName: 'pv1',
  },
  status: { phase: 'Bound', capacity: { storage: '1Gi' } },
}
const snapshot = {
  metadata: metadata('safe'),
  spec: { source: { persistentVolumeClaimName: 'cache' } },
  status: { restoreSize: '1Gi', readyToUse: true },
}
const fixtures = [
  ['', 'pods', 'Pod', [pod]],
  [
    '',
    'services',
    'Service',
    [
      {
        metadata: metadata('api'),
        spec: {
          selector: { app: 'api' },
          ports: [{ port: 80, targetPort: 8080 }],
        },
      },
    ],
  ],
  [
    'discovery.k8s.io',
    'endpointslices',
    'EndpointSlice',
    [
      {
        metadata: metadata('api-a', {
          labels: { 'kubernetes.io/service-name': 'api' },
        }),
        endpoints: [
          {
            addresses: ['10.0.0.1'],
            targetRef: { kind: 'Pod', name: 'api-1', uid: 'api-1' },
            conditions: { ready: false },
          },
          { targetRef: { kind: 'Pod', name: 'api-1', uid: 'old' } },
        ],
      },
    ],
  ],
  [
    'networking.k8s.io',
    'networkpolicies',
    'NetworkPolicy',
    [
      {
        metadata: metadata('front'),
        spec: {
          podSelector: {
            matchExpressions: [
              { key: 'app', operator: 'In', values: ['api'] },
              { key: 'db', operator: 'DoesNotExist' },
            ],
          },
        },
      },
      {
        metadata: metadata('db'),
        spec: { podSelector: { matchLabels: { app: 'db' } } },
      },
    ],
  ],
  [
    'networking.k8s.io',
    'ingresses',
    'Ingress',
    [
      {
        metadata: metadata('shop'),
        spec: {
          rules: [
            {
              host: 'shop.test',
              http: {
                paths: [
                  {
                    path: '/api',
                    backend: { service: { name: 'api', port: { number: 80 } } },
                  },
                ],
              },
            },
          ],
        },
      },
    ],
  ],
  [
    gateway,
    'gateways',
    'Gateway',
    [
      {
        metadata: metadata('edge'),
        spec: { listeners: [{ port: 443, name: 'https', protocol: 'HTTPS' }] },
      },
    ],
  ],
  [
    gateway,
    'httproutes',
    'HTTPRoute',
    [
      {
        metadata: metadata('cart'),
        spec: {
          parentRefs: [{ name: 'edge' }],
          rules: [
            {
              backendRefs: [
                { name: 'api', port: 80, weight: 80 },
                { name: 'api', namespace: 'private', weight: 20 },
              ],
            },
          ],
        },
      },
    ],
  ],
  ['', 'persistentvolumeclaims', 'PersistentVolumeClaim', [claim]],
  [
    '',
    'persistentvolumes',
    'PersistentVolume',
    [
      {
        metadata: { name: 'pv1' },
        spec: {
          claimRef: { name: 'cache', namespace: ns },
          csi: {
            driver: 'disk.csi.example',
            volumeAttributes: { secret: 'redact' },
          },
        },
      },
    ],
    false,
  ],
  [
    'storage.k8s.io',
    'storageclasses',
    'StorageClass',
    [
      {
        metadata: { name: 'ssd' },
        allowVolumeExpansion: true,
        provisioner: 'disk.csi.example',
      },
    ],
    false,
  ],
  [snap, 'volumesnapshots', 'VolumeSnapshot', [snapshot]],
  [snap, 'volumesnapshotclasses', 'VolumeSnapshotClass', null, false],
]

async function setup(t, rows = structuredClone(fixtures)) {
  const temp = await mkdtemp(join(tmpdir(), 'keel-path-'))
  const config = join(temp, 'cfg')
  const writes = []
  const server = createServer(async (req, res) => {
    const { pathname } = new URL(req.url, 'http://127.0.0.1')
    function send(v, status = 200) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(v))
    }
    if (req.method !== 'GET') {
      let raw = ''
      for await (const part of req) raw += part
      const body = JSON.parse(raw)
      writes.push({ pathname, body, method: req.method })
      return send(body)
    }
    if (['/api', '/apis'].includes(pathname)) {
      const groups = [...new Set(rows.map((r) => r[0]))].filter(
        (n) => !!n === (pathname === '/apis'),
      )
      return send({
        items: groups.map((name) => ({
          metadata: { name },
          versions: [
            {
              version: 'v1',
              resources: rows
                .filter((r) => r[0] === name)
                .map(([, resource, kind, , scoped = true]) => ({
                  resource,
                  responseKind: { kind },
                  scope: scoped ? 'Namespaced' : 'Cluster',
                  verbs: ['list', 'get'],
                })),
            },
          ],
        })),
      })
    }
    for (const [group, kind, , items, scoped = true] of rows) {
      const api =
        (group ? '/apis/' + group : '/api') +
        '/v1' +
        (scoped ? '/namespaces/shop' : '') +
        '/' +
        kind
      if (pathname === api.replace('/namespaces/shop', '') && scoped)
        return items ? send({ items }) : send({ message: 'denied' }, 403)
      if (pathname === api)
        return items ? send({ items }) : send({ message: 'denied' }, 403)
      if (pathname === api + '/' + items?.[0]?.metadata.name)
        return send(items[0])
    }
    send({ message: 'unexpected ' + pathname }, 404)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await rm(temp, { force: true, recursive: true })
  })
  await writeFile(
    config,
    JSON.stringify({
      clusters: [
        {
          name: 'demo',
          cluster: { server: 'http://127.0.0.1:' + server.address().port },
        },
      ],
      contexts: [
        { name: 'demo', context: { cluster: 'demo', user: 'reader' } },
      ],
      users: [{ name: 'reader', user: {} }],
    }),
  )
  return {
    writes,
    call: (op, args = {}) =>
      topology({
        op: 'topology.' + op,
        config,
        namespace: ns,
        context: 'demo',
        name: 'cache',
        ...args,
      }),
  }
}
test('Network joins routes by namespace and endpoint pods by UID, retaining readiness and policy selection', async (t) => {
  const { call } = await setup(t)
  const {
    services: [svc],
    unresolved,
    warnings,
  } = await call('network')
  assert.deepEqual(warnings, [])
  assert.equal(svc.paths.length, 2)
  assert.equal(svc.paths[0].matches[0].path.value, '/api')
  assert.equal(svc.paths[1].parents[0].gateway.listeners[0].port, 443)
  assert.equal(unresolved[0].namespaceRef, 'private')
  const [actual, stale] = svc.slices[0].endpoints
  assert.equal(actual.pod.name, 'api-1')
  assert.equal(actual.conditions.ready, false)
  assert.equal(stale.pod, null)
  assert.deepEqual(svc.policies, ['front'])
})
test('Storage retains partial visibility and guards expansion, snapshot and restore operations', async (t) => {
  const { call, writes } = await setup(t)
  const data = await call('storage')
  assert.equal(data.claims[0].pods[0].volume, 'store')
  assert.equal(data.claims[0].objectVersion, '17')
  await assert.rejects(
    call('expand', { objectVersion: '16', capacity: '3Gi' }),
    /changed/,
  )
  await assert.rejects(
    call('snapshot', { objectVersion: '16', snapshotName: 'stale' }),
    /changed/,
  )
  assert.equal(data.claims[0].volume, data.volumes[0].name)
  assert.doesNotMatch(JSON.stringify(data), /redact/)
  assert.equal(data.classes[0].expansion, true)
  assert.match(data.warnings[0], /denied/)
  for (const capacity of ['1G', '1024Mi', '0.5Gi', '1Gi'])
    await assert.rejects(call('expand', { capacity }), /larger/)
  await assert.rejects(
    call('expand', { capacity: '2Gi', uid: 'old' }),
    /replaced/,
  )
  await assert.rejects(
    call('restore', { name: 'safe', claimName: 'copy', capacity: '10Mi' }),
    /at least/,
  )
  assert.equal(writes.length, 0)
  await call('expand', { capacity: '1.5Gi' })
  await call('snapshot', { snapshotName: 'today', snapshotClass: 'fast' })
  await call('restore', {
    name: 'safe',
    claimName: 'copy',
    capacity: '2Gi',
    storageClass: 'ssd',
  })
  const [patch, take, restore] = writes
  assert.equal(patch.method, 'PATCH')
  assert.equal(patch.body.metadata.resourceVersion, '17')
  assert.equal(patch.body.spec.resources.requests.storage, '1.5Gi')
  assert.equal(
    take.pathname,
    '/apis/snapshot.storage.k8s.io/v1/namespaces/shop/volumesnapshots',
  )
  assert.equal(take.body.spec.source.persistentVolumeClaimName, 'cache')
  assert.equal(take.body.spec.volumeSnapshotClassName, 'fast')
  assert.equal(restore.method, 'POST')
  assert.equal(
    restore.pathname,
    '/api/v1/namespaces/shop/persistentvolumeclaims',
  )
  assert.equal(restore.body.metadata.name, 'copy')
  assert.equal(restore.body.spec.dataSource.name, 'safe')
})

test('all-namespace joins retain scope, owner UIDs and missing claims', async (t) => {
  const rows = structuredClone(fixtures)
  const items = (kind) => rows.find((r) => r[1] === kind)[3]
  const privateMeta = (name) =>
    metadata(name, { namespace: 'private', uid: 'other-' + name })
  items('services').push({
    metadata: privateMeta('api'),
    spec: { selector: { app: 'api' } },
  })
  items('pods').push({
    metadata: { ...privateMeta('api-1'), labels: { app: 'api' } },
    spec: pod.spec,
  })
  items('endpointslices')[0].endpoints.push({
    targetRef: { kind: 'Pod', name: 'api-1', namespace: 'private' },
  })
  items('endpointslices').push({
    metadata: metadata('api-b', {
      labels: { 'kubernetes.io/service-name': 'api' },
      ownerReferences: [{ kind: 'Service', name: 'api', uid: 'old' }],
    }),
  })
  items('pods')[0].spec.volumes.push({
    name: 'scratch',
    ephemeral: { volumeClaimTemplate: {} },
  })
  items('persistentvolumeclaims').push({
    metadata: metadata('api-1-scratch', {
      ownerReferences: [{ kind: 'Pod', controller: true, uid: 'old' }],
    }),
  })
  const { call } = await setup(t, rows)
  const network = await call('network', { namespace: '' })
  assert.equal(network.unresolved.length, 0)
  assert.equal(network.services[0].slices.length, 1)
  assert.equal(network.services[0].slices[0].endpoints.at(-1).pod, null)
  assert.equal(network.services[1].paths[0].weight, 20)
  assert.equal(network.services[1].policies.length, 0)
  assert.match(network.warnings[0], /Service owner/)
  const storage = await call('storage', { namespace: '' })
  assert.equal(storage.claims[0].pods.length, 1)
  assert.equal(storage.claims[1].pods.length, 0)
  assert.deepEqual(
    storage.missing.map((p) => [p.namespace, p.claim, p.reason]),
    [
      ['shop', 'api-1-scratch', 'Different owner'],
      ['private', 'cache', 'Missing or unreadable'],
    ],
  )
})
