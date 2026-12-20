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
async function fixture(t, pods, intercept = () => false) {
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
    const writing = req.method !== 'GET'
    if (writing)
      writes.push({ path, body: JSON.parse(body), method: req.method })
    if (await intercept({ req, path, send, nodes, pods })) return
    if (writing) {
      if (req.method === 'PATCH')
        Object.assign(nodes[0].spec, JSON.parse(body).spec)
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

test('drain resumes unattempted UIDs, respects cordon and refuses a changed scope', async (t) => {
  const pods = [pod('locked'), pod('free'), pod('last')]
  const { run, writes, nodes } = await fixture(t, pods)
  const first = await run('drain', { batchSize: 1 })
  assert.deepEqual(first.resume.pending, ['free', 'last'])
  assert.equal(first.partial, true)
  assert.equal(first.blocked[0].statusCode, 429)
  const resume = first.resume
  await assert.rejects(
    run('drain', { resume, allowEmptyDir: true }),
    /same context/,
  )
  nodes[0].spec.unschedulable = false
  await assert.rejects(run('drain', { resume }), /uncordoned/)
  nodes[0].spec.unschedulable = true
  nodes[0].metadata.uid = 'new'
  await assert.rejects(run('drain', { resume }), /replaced/)
  nodes[0].metadata.uid = 'id-a'
  pods[1].metadata.uid = 'reused-name'
  pods.push(pod('new'))
  const next = await run('drain', { resume })
  assert.deepEqual(next.noLongerAssigned, ['free'])
  assert.equal(next.resume, null)
  assert.deepEqual(
    next.accepted.map((p) => p.uid),
    ['last'],
  )
  assert.deepEqual(
    writes.filter((w) => w.method === 'POST').map((w) => w.body.metadata.name),
    ['locked', 'last'],
  )
})

test('drain aborts stalled eviction requests, reports uncertain outcomes and stops submitting', async (t) => {
  const pods = Array.from({ length: 12 }, (_, i) => pod('p' + i))
  let stall = true
  const { run, writes } = await fixture(
    t,
    pods,
    ({ req }) => stall && req.method === 'POST',
  )
  const first = await run('drain', { timeoutSeconds: 1 })
  assert.match(first.warning, /deadline/i)
  assert.equal(first.unknown.length, 4)
  assert.equal(first.blocked.length, 0)
  assert.equal(first.resume.pending.length, 8)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(writes.length, 5)
  stall = false
  const second = await run('drain', { resume: first.resume })
  assert.deepEqual(
    second.accepted.map((p) => p.uid).sort(),
    first.resume.pending.sort(),
  )
})

test('drain reports partial data when verification fails after successful requests', async (t) => {
  let calls = 0
  const { run } = await fixture(t, [pod('p')], ({ path, send }) => {
    if (path === '/api/v1/pods' && ++calls === 2) {
      send({ message: 'denied' }, 403)
      return true
    }
  })
  const d = await run('drain')
  assert.equal(d.remaining, null)
  assert.equal(d.accepted.length, 1)
  assert.equal(d.partial, true)
  assert.match(d.warning, /denied/)
})

const target = { namespace: 'app', name: 'waiting' }
const required = 'requiredDuringSchedulingIgnoredDuringExecution'
const labels = { app: 'api', revision: '2' }
function peer(name, nodeName, extra = {}) {
  const p = pod(name, { nodeName, ...extra })
  p.metadata.labels = { ...labels }
  return p
}

test('hard topology spread respects namespace, matchLabelKeys, taint inclusion and minimum domains', async (t) => {
  const spread = {
    topologyKey: 'zone',
    maxSkew: 1,
    whenUnsatisfiable: 'DoNotSchedule',
    labelSelector: { matchLabels: { app: 'api' } },
    matchLabelKeys: ['revision'],
  }
  const incoming = peer('waiting', '', { topologySpreadConstraints: [spread] })
  const other = peer('other', 'a'),
    old = peer('old', 'a'),
    leaving = peer('leaving', 'a')
  other.metadata.namespace = 'another'
  old.metadata.labels.revision = '1'
  leaving.metadata.deletionTimestamp = '2025-01-02'
  const { run } = await fixture(t, [
    incoming,
    other,
    old,
    leaving,
    peer('one', 'b'),
  ])
  const inspect = async () =>
    (await run('scheduling', target)).nodes[1].blockers.join(' ')
  assert.match(await inspect(), /Topology spread.*skew 2/)
  spread.nodeTaintsPolicy = 'Honor'
  assert.equal(await inspect(), '')
  spread.minDomains = 2
  assert.match(await inspect(), /Topology spread/)
  spread.whenUnsatisfiable = 'ScheduleAnyway'
  assert.equal(await inspect(), '')
})

test('existing pods can exclude a domain with required anti-affinity, and missing namespace data is unknown', async (t) => {
  const incoming = peer('waiting', '')
  const term = {
    topologyKey: 'zone',
    labelSelector: { matchLabels: { app: 'api' } },
    namespaceSelector: { matchLabels: { team: 'north' } },
    matchLabelKeys: ['revision'],
  }
  const other = peer('other', 'b', {
    affinity: { podAntiAffinity: { [required]: [term] } },
  })
  other.metadata.namespace = 'different'
  let denied = false
  const { run } = await fixture(t, [incoming, other], ({ path, send }) => {
    if (path != '/api/v1/namespaces') return
    if (denied) send({ message: 'forbidden' }, 403)
    else
      send({
        items: [{ metadata: { name: 'app', labels: { team: 'north' } } }],
      })
    return true
  })
  let d = await run('scheduling', target)
  assert.match(
    d.nodes[1].blockers.join(' '),
    /anti-affinity on different\/other/,
  )
  denied = true
  d = await run('scheduling', target)
  assert.equal(d.nodes[1].assessment, 'unknown')
  assert.equal(d.nodes[1].blockers.length, 0)
  assert.match(d.warnings.join(' '), /Namespace labels unavailable/)
  term.namespaceSelector = {}
  term.matchLabelKeys = []
  term.mismatchLabelKeys = ['revision']
  d = await run('scheduling', target)
  assert.equal(d.nodes[1].assessment, 'no-conflict')
  assert.deepEqual(d.warnings, [])
})

test('storage evidence follows only referenced claims, bound PV affinity and delayed provisioning', async (t) => {
  const volumes = ['cache', 'db', 'cache'].map((claimName) => ({
    persistentVolumeClaim: { claimName },
  }))
  const incoming = peer('waiting', '', { volumes })
  const seen = []
  const { run } = await fixture(t, [incoming], ({ path, send }) => {
    seen.push(path)
    if (path.endsWith('/persistentvolumeclaims/db'))
      send({
        metadata: { uid: 'id-db' },
        status: { phase: 'Bound' },
        spec: { volumeName: 'disk' },
      })
    else if (path.endsWith('/persistentvolumes/disk'))
      send({
        spec: {
          claimRef: { name: 'db', namespace: 'app', uid: 'id-db' },
          nodeAffinity: {
            required: {
              nodeSelectorTerms: [
                {
                  matchExpressions: [
                    { key: 'zone', operator: 'In', values: ['west'] },
                  ],
                },
              ],
            },
          },
        },
      })
    else if (path.endsWith('/persistentvolumeclaims/cache'))
      send({
        metadata: {
          uid: 'id-cache',
          annotations: { 'volume.kubernetes.io/selected-node': 'a' },
        },
        status: { phase: 'Pending' },
        spec: { storageClassName: 'fast' },
      })
    else if (path.endsWith('/storageclasses/fast'))
      send({
        volumeBindingMode: 'WaitForFirstConsumer',
        allowedTopologies: [
          { matchLabelExpressions: [{ key: 'zone', values: ['west'] }] },
        ],
      })
    else return
    return true
  })
  const d = await run('scheduling', target)
  assert.equal(seen.filter((x) => x.endsWith('/cache')).length, 1)
  assert.equal(d.claims.length, 2)
  assert.match(d.nodes[1].blockers.join(' '), /PV disk node affinity mismatch/)
  assert.match(
    d.nodes[1].notes.join(' '),
    /selected a.*outside dynamic provisioning topology/,
  )
  assert.doesNotMatch(d.nodes[0].blockers.join(' '), /PV disk/)
  assert.deepEqual(d.warnings, [])
})

test('Volcano evidence uses the named PodGroup, queue state and UID-filtered events without inferring preemption', async (t) => {
  const p = peer('waiting', '', {
    schedulerName: 'volcano',
    priority: 100,
    preemptionPolicy: 'Never',
  })
  p.status.nominatedNodeName = 'b'
  p.metadata.annotations = {
    'scheduling.k8s.io/group-name': 'group',
    private: 'do-not-send',
  }
  const { run } = await fixture(t, [p], ({ req, path, send }) => {
    if (
      path ===
      '/apis/scheduling.volcano.sh/v1beta1/namespaces/app/podgroups/group'
    )
      send({
        metadata: { name: 'group', namespace: 'app', uid: 'pg' },
        spec: { queue: 'batch', minMember: 3 },
        status: { phase: 'Pending' },
      })
    else if (path === '/apis/scheduling.volcano.sh/v1beta1/queues/batch')
      send({
        metadata: { name: 'batch', uid: 'queue' },
        status: { state: 'Closed', pending: 4 },
      })
    else if (path.endsWith('/events')) {
      const uid = new URL(req.url, 'http://localhost').searchParams
        .get('fieldSelector')
        .split('=')[1]
      send({
        items: [
          {
            involvedObject: { uid },
            reason: uid === 'waiting' ? 'Waiting' : 'Queued',
            message: 'held',
            source: { component: 'volcano' },
          },
          {
            involvedObject: { uid: 'wrong' },
            reason: 'Preempted',
            message: 'stale',
          },
        ],
      })
    } else return
    return true
  })
  const d = await run('scheduling', target)
  assert.equal(d.podGroup.minMember, 3)
  assert.equal(d.queue.state, 'Closed')
  assert.equal(d.queue.pending, 4)
  assert.equal(d.preemption.nominatedNode, 'b')
  assert.equal(d.preemption.reported, false)
  assert.equal(d.preemption.policy, 'Never')
  assert.equal(d.evidence.length, 3)
  assert.equal(d.nodes[1].assessment, 'unknown')
  assert.doesNotMatch(JSON.stringify(d), /do-not-send|stale/)
})

test('events survive denied cluster lists and include explicit preemption evidence', async (t) => {
  const p = peer('waiting', '')
  const { run } = await fixture(t, [p], ({ path, send }) => {
    if (path === '/api/v1/nodes' || path === '/api/v1/pods')
      send({ message: 'forbidden' }, 403)
    else if (path.endsWith('/events'))
      send({
        items: [
          { reason: 'FailedScheduling', message: 'Preemption is not helpful' },
        ],
      })
    else return
    return true
  })
  const d = await run('scheduling', target)
  assert.equal(d.preemption.reported, true)
  assert.deepEqual(d.nodes, [])
  assert.equal(d.warnings.length, 2)
})

test('cancelling a drain cancels in-flight requests and prohibits later writes', async (t) => {
  const controller = new AbortController()
  const pods = Array.from({ length: 25 }, (_, i) => pod('p' + i))
  const { run, writes } = await fixture(t, pods, ({ req }) => {
    if (req.method !== 'POST') return
    controller.abort()
    return true
  })
  const result = await run('drain', { signal: controller.signal })
  assert.match(result.warning, /cancelled/)
  assert.equal(result.unknown.length, 4)
  assert.equal(result.resume.pending.length, 21)
  assert.equal(result.remaining, null)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.ok(writes.length <= 5)
})

test('node drain rejects invalid budgets before writes and never evicts when cordon is uncertain', async (t) => {
  const { run, writes } = await fixture(t, [pod('p')], ({ req, send }) => {
    if (req.method !== 'PATCH') return
    send({ message: 'conflict' }, 409)
    return true
  })
  await assert.rejects(run('drain', { batchSize: 21 }), /deadline/)
  await assert.rejects(run('drain', { timeoutSeconds: 200 }), /deadline/)
  assert.deepEqual(writes, [])
  const result = await run('drain')
  assert.equal(result.cordoned, null)
  assert.equal(result.partial, true)
  assert.match(result.warning, /conflict/)
  assert.deepEqual(
    writes.map((w) => w.method),
    ['PATCH'],
  )
})
