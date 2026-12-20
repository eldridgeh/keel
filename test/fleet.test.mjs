import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fleet, tools } from '../src/fleet.mjs'

const node = (name, zone) => ({
  metadata: {
    name,
    uid: 'id-' + name,
    resourceVersion: '10',
    labels: { zone },
  },
  spec: {
    taints: zone === 'west' ? [{ key: 'reserved', effect: 'NoSchedule' }] : [],
  },
  status: {
    conditions: [{ type: 'Ready', status: 'True' }],
    capacity: { cpu: '4', memory: '8Gi', pods: '20' },
    allocatable: { cpu: '3500m', memory: '7Gi', pods: '18' },
  },
})
function pod(name, spec = {}, kind = 'ReplicaSet') {
  return {
    metadata: {
      uid: name,
      name,
      namespace: 'app',
      ownerReferences: kind ? [{ kind, controller: true }] : [],
    },
    spec: {
      nodeName: 'a',
      containers: [
        { resources: { requests: { cpu: '100m', memory: '20Mi' } } },
      ],
      ...spec,
    },
    status: {
      phase: spec.nodeName === '' ? 'Pending' : 'Running',
      conditions: [{ type: 'Ready', status: 'True' }],
    },
  }
}
async function fixture(t, pods) {
  const root = await mkdtemp(join(tmpdir(), 'fleet-'))
  const nodes = [node('a', 'west'), node('b', 'east')]
  const writes = []
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    let body = ''
    for await (const chunk of req) body += chunk
    const send = (value, status = 200) => {
      res.statusCode = status
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'GET') {
      writes.push({ path, body: JSON.parse(body), method: req.method })
      if (path.endsWith('/locked/eviction'))
        return send({ message: 'Disruption budget would be violated.' }, 429)
      return send(nodes[0])
    }
    switch (path) {
      case '/api/v1/nodes':
        return send({ items: nodes })
      case '/api/v1/nodes/a':
        return send(nodes[0])
      case '/api/v1/pods':
        return send({ items: pods })
      case '/api/v1/namespaces/app/pods/waiting':
        return send(pods.find((p) => p.metadata.name === 'waiting'))
      case '/api/v1/namespaces/app/events':
        return send({
          items: [{ reason: 'FailedScheduling', message: 'No placement' }],
        })
      case '/apis/metrics.k8s.io/v1beta1/nodes':
        return send({
          items: [
            {
              metadata: { name: 'a' },
              usage: { cpu: '250000000n', memory: '2Gi' },
            },
          ],
        })
      case '/version':
        return send({ gitVersion: 'v1.35.0' })
      default:
        return send({ message: 'Not found' }, 404)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await rm(root, { force: true, recursive: true })
  })
  const config = join(root, 'config')
  await writeFile(
    config,
    JSON.stringify({
      clusters: [
        {
          name: 'loop',
          cluster: { server: 'http://127.0.0.1:' + server.address().port },
        },
      ],
      contexts: [{ name: 'test', context: { cluster: 'loop' } }],
      'current-context': 'test',
    }),
  )
  return {
    nodes,
    writes,
    run: (op, args = {}) =>
      fleet({ config, op: 'fleet.' + op, context: 'test', name: 'a', ...args }),
  }
}

test('fleet totals count overlapping init sidecars and overhead, and never treat partial metrics as zero', async (t) => {
  const long = pod('build', {
    initContainers: [
      { restartPolicy: 'Always', resources: { requests: { cpu: '250m' } } },
      { resources: { requests: { cpu: '2' } } },
    ],
    overhead: { cpu: '50m' },
  })
  const finished = pod('old')
  finished.status.phase = 'Succeeded'
  const { run, nodes } = await fixture(t, [
    long,
    finished,
    pod('waiting', { nodeName: '' }),
  ])
  nodes[0].status.conditions.push({ type: 'DiskPressure', status: 'True' })
  const d = await run('summary')
  assert.equal(d.totals.requested.cpu, 2.3)
  assert.equal(d.totals.allocatable.memory, 14 * 2 ** 30)
  assert.equal(d.totals.usage, null)
  assert.equal(d.nodes[0].usage.cpu, 0.25)
  assert.deepEqual(d.nodes[0].pressure, ['DiskPressure'])
  assert.equal(d.pending, 1)
  assert.match(d.warnings.join(' '), /1 of 2/)
  const detail = await run('node')
  assert.equal(detail.pods.length, 2)
  assert.equal(detail.requested.pods, 1)
  assert.equal(detail.usage, null)
  assert.match(detail.warnings.join(' '), /Usage unavailable/)
})

test('scheduler reports exact conflicts, tolerations, required affinity alternatives and primary events', async (t) => {
  const p = pod('waiting', {
    nodeName: '',
    nodeSelector: { zone: 'east' },
    affinity: {
      nodeAffinity: {
        requiredDuringSchedulingIgnoredDuringExecution: {
          nodeSelectorTerms: [
            { matchExpressions: [{ key: 'other', operator: 'Exists' }] },
            {
              matchFields: [
                { key: 'metadata.name', operator: 'In', values: ['b'] },
              ],
            },
          ],
        },
      },
    },
    containers: [{ resources: { requests: { cpu: '3500m' } } }],
  })
  const { run } = await fixture(t, [pod('tenant'), p])
  const inspect = () => run('scheduling', { namespace: 'app', name: 'waiting' })
  const d = await inspect()
  assert.deepEqual(d.nodes[1].blockers, [])
  const text = d.nodes[0].blockers.join(' ')
  for (const issue of [
    'affinity mismatch',
    'zone requires east',
    'Insufficient cpu',
    'Untolerated reserved',
  ])
    assert.ok(text.includes(issue), issue)
  assert.equal(d.evidence[0].message, 'No placement')
  p.spec.tolerations = [{ operator: 'Exists', effect: 'NoSchedule' }]
  assert.doesNotMatch(
    (await inspect()).nodes[0].blockers.join(' '),
    /Untolerated/,
  )
})

test('drain cordons first, respects API refusals and reports local, standalone and controller exceptions', async (t) => {
  const mirror = pod('static')
  mirror.metadata.annotations = { 'kubernetes.io/config.mirror': 'hash' }
  const { run, writes } = await fixture(t, [
    pod('locked'),
    pod('free'),
    mirror,
    pod('daemon', {}, 'DaemonSet'),
    pod('solo', {}, null),
    pod('local', { volumes: [{ emptyDir: {} }] }),
    pod('other', { nodeName: 'b' }),
  ])
  const result = await run('drain', { uid: 'id-a' })
  assert.deepEqual(
    writes.map((w) => w.method),
    ['PATCH', 'POST', 'POST'],
  )
  assert.equal(writes[0].body.spec.unschedulable, true)
  assert.equal(writes[0].body.metadata.resourceVersion, '10')
  assert.equal(writes[1].path, '/api/v1/namespaces/app/pods/locked/eviction')
  assert.equal(writes[1].body.apiVersion, 'policy/v1')
  assert.deepEqual(writes[1].body.deleteOptions, {
    preconditions: { uid: 'locked' },
  })
  assert.equal(result.blocked[0].statusCode, 429)
  assert.equal(result.accepted[0].name, 'free')
  assert.equal(result.skipped.length, 4)
  assert.ok(result.remaining.some((p) => p.name === 'free'))
})

test('node edits preserve unrelated taints and reject replaced targets', async (t) => {
  const { run, writes } = await fixture(t, [])
  await assert.rejects(run('cordon', { uid: 'old' }), /replaced/)
  await run('uncordon')
  await run('taint', {
    key: 'pool',
    effect: 'NoSchedule',
    value: 'ci',
    action: 'set',
  })
  await run('label', { key: 'zone', action: 'remove' })
  assert.equal(writes[0].body.spec.unschedulable, false)
  assert.equal(writes[1].body.spec.taints.length, 2)
  assert.equal(writes[2].body.metadata.labels.zone, null)
  assert.equal(tools.length, 8)
})
