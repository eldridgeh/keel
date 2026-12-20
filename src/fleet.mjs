// Node-wide requests must include every namespace, including system workloads.
import { api } from './client.mjs'

export const fields = {
  key: { type: 'string', description: 'Kubernetes label or taint key.' },
  value: {
    type: 'string',
    description: 'Value for set. Defaults to an empty string.',
  },
  action: { type: 'string', enum: ['set', 'remove'] },
  effect: {
    type: 'string',
    enum: ['NoSchedule', 'PreferNoSchedule', 'NoExecute'],
  },
  allowEmptyDir: {
    type: 'boolean',
    description:
      'Also evict managed pods using emptyDir, losing their local data.',
  },
}
const node = ['context', 'name']
export const tools = [
  [
    'fleet.summary',
    'Cluster node health and pressure, pod problems, usage, capacity and requests across namespaces. CPU is in cores and memory in bytes.',
    ['context'],
  ],
  [
    'fleet.node',
    'Inspect a node, its conditions, labels, taints, resource allocation, pods and eviction eligibility.',
    node,
    ['uid'],
  ],
  [
    'fleet.scheduling',
    'Read scheduler evidence and compare a pod against each node’s constraints and resource availability. This is a snapshot, not a scheduler simulation.',
    [...node, 'namespace'],
    ['uid'],
  ],
  ['fleet.cordon', 'Mark the named node unschedulable.', node, ['uid'], true],
  [
    'fleet.uncordon',
    'Allow scheduling on the named node.',
    node,
    ['uid'],
    true,
  ],
  [
    'fleet.drain',
    'Cordon a node and submit policy/v1 pod evictions. Reports skipped and blocked pods. Use keel_fleet_node to check termination.',
    node,
    ['uid', 'allowEmptyDir'],
    true,
  ],
  [
    'fleet.label',
    'Set or remove one node label.',
    [...node, 'key', 'action'],
    ['value', 'uid'],
    true,
  ],
  [
    'fleet.taint',
    'Set or remove a node taint by key and effect. NoExecute can evict pods.',
    [...node, 'key', 'action', 'effect'],
    ['value', 'uid'],
    true,
  ],
]

function id(s) {
  if (typeof s !== 'string' || !/^[a-z0-9][a-z0-9.-]*$/.test(s))
    throw Error('Invalid Kubernetes object name.')
  return s
}
async function list(a, path, fieldSelector) {
  const result = []
  const query = new URLSearchParams({ limit: '500' })
  if (fieldSelector) query.set('fieldSelector', fieldSelector)
  do {
    const page = await api(a, path + '?' + query)
    if (!Array.isArray(page?.items)) throw Error('Expected a Kubernetes list.')
    result.push(...page.items)
    if (!page.metadata?.continue) return result
    query.set('continue', page.metadata.continue)
  } while (true)
}
const nodesPath = '/api/v1/nodes'
const podsPath = '/api/v1/pods'
const metricsPath = '/apis/metrics.k8s.io/v1beta1/nodes'
const nodePath = (a) => nodesPath + '/' + id(a.name)
function checkUid(a, obj) {
  if (a.uid && obj.metadata.uid !== a.uid)
    throw Error(
      'The selected object has been replaced. Refresh to inspect the new one.',
    )
  return obj
}
const getNode = async (a) => checkUid(a, await api(a, nodePath(a)))
const podsOn = async (a) =>
  (await list(a, podsPath, 'spec.nodeName=' + id(a.name))).filter(
    (p) => p.spec.nodeName === a.name,
  )
const nameOf = (o) => o.metadata.name
const active = (p) => !['Failed', 'Succeeded'].includes(p.status?.phase)
const condition = (o, type) =>
  o.status?.conditions?.find((c) => c.type === type)
const ref = (p) => ({
  name: nameOf(p),
  namespace: p.metadata.namespace,
  uid: p.metadata.uid,
})

const unit = {
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  k: 1e3,
  K: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
}
function quantity(value) {
  const [, number, suffix] =
    /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)([a-zA-Z]*)$/.exec(
      String(value),
    ) || []
  if (!number || (suffix && !Object.hasOwn(unit, suffix)))
    throw Error('Unknown resource quantity.')
  return Number(number) * (unit[suffix] || 1)
}
function quantities(values) {
  return Object.fromEntries(
    Object.entries(values || {}).map(([k, v]) => [k, quantity(v)]),
  )
}
function add(total, values, op = (a, b) => a + b) {
  for (const [key, n] of Object.entries(values))
    total[key] = op(total[key] || 0, n)
  return total
}
function requests(p) {
  const spec = p.spec
  const init = {},
    running = {}
  // Restartable init containers stay alive alongside later init and app containers.
  for (const c of spec.initContainers || []) {
    const req = quantities(c.resources?.requests)
    add(init, add({ ...running }, req), Math.max)
    if (c.restartPolicy === 'Always') add(running, req)
  }
  for (const c of spec.containers || [])
    add(running, quantities(c.resources?.requests))
  add(running, init, Math.max)
  Object.assign(running, quantities(spec.resources?.requests))
  return add(running, quantities(spec.overhead))
}

function eviction(p, allowEmptyDir) {
  if (!active(p)) return 'Finished'
  if (p.metadata.deletionTimestamp) return 'Terminating'
  if (p.metadata.annotations?.['kubernetes.io/config.mirror'])
    return 'Static pod'
  const owner = p.metadata.ownerReferences?.find((o) => o.controller)
  if (owner?.kind === 'DaemonSet') return 'DaemonSet'
  if (!owner) return 'Unmanaged'
  if (!allowEmptyDir && p.spec.volumes?.some((v) => v.emptyDir != null))
    return 'Local emptyDir'
  return null
}

function podReason(p) {
  const reasons = [
    ...(p.status?.initContainerStatuses || []),
    ...(p.status?.containerStatuses || []),
  ]
  const state = p.status?.phase || 'Unknown'
  return p.metadata.deletionTimestamp
    ? 'Terminating'
    : reasons.find((c) => c.state?.waiting?.reason)?.state.waiting.reason ||
        p.status?.reason ||
        (state === 'Running' && condition(p, 'Ready')?.status !== 'True'
          ? 'Not ready'
          : state)
}
function podRow(p) {
  return {
    ...ref(p),
    state: p.status?.phase || 'Unknown',
    reason: podReason(p),
    node: p.spec.nodeName,
    requests: requests(p),
    skip: eviction(p, false),
  }
}
function indexPods(pods) {
  const map = new Map()
  for (const p of pods || []) {
    const name = p.spec.nodeName
    if (!name || !active(p)) continue
    if (!map.has(name)) map.set(name, { pods: 0, cpu: 0, memory: 0 })
    const total = map.get(name)
    total.pods++
    add(total, requests(p))
  }
  return map
}
function describeNode(n, alloc, metric) {
  const name = nameOf(n)
  return {
    name,
    uid: n.metadata.uid,
    ready: condition(n, 'Ready')?.status || 'Unknown',
    pressure: (n.status?.conditions || [])
      .filter(
        (c) =>
          (/Pressure$/.test(c.type) || c.type === 'NetworkUnavailable') &&
          c.status === 'True',
      )
      .map((c) => c.type),
    cordoned: !!n.spec?.unschedulable,
    capacity: quantities(n.status?.capacity),
    allocatable: quantities(n.status?.allocatable),
    requested: alloc ? alloc.get(name) || { pods: 0, cpu: 0, memory: 0 } : null,
    usage:
      metric?.usage?.cpu != null && metric?.usage?.memory != null
        ? quantities(metric.usage)
        : null,
    measuredAt: metric?.timestamp,
    version: n.status?.nodeInfo?.kubeletVersion,
  }
}
function optional(warnings, title, promise) {
  return promise.catch((e) => {
    warnings.push(title + ' · ' + e.message)
    return null
  })
}
async function summary(a) {
  const warnings = []
  const [nodes, pods, metrics, version] = await Promise.all([
    list(a, nodesPath),
    optional(warnings, 'Pod list unavailable', list(a, podsPath)),
    optional(warnings, 'Node usage unavailable', list(a, metricsPath)),
    optional(warnings, 'Version unavailable', api(a, '/version')),
  ])
  const byNode = new Map(metrics?.map((m) => [nameOf(m), m]))
  const alloc = pods && indexPods(pods)
  const rows = nodes.map((n) => describeNode(n, alloc, byNode.get(nameOf(n))))
  const covered = rows.filter((n) => n.usage).length
  if (metrics && covered < rows.length)
    warnings.push(
      'Usage reported for ' +
        covered +
        ' of ' +
        rows.length +
        ' nodes. Cluster totals unavailable.',
    )
  const problems = []
  let pending = 0
  for (const p of pods || []) {
    if (p.status?.phase === 'Succeeded' || p.metadata.deletionTimestamp)
      continue
    if (p.status?.phase === 'Pending') pending++
    if (podReason(p) !== 'Running') problems.push(podRow(p))
  }
  const totals = {}
  for (const key of ['capacity', 'allocatable', 'usage', 'requested']) {
    totals[key] =
      rows.length && rows.every((r) => r[key])
        ? rows.reduce((acc, n) => add(acc, n[key]), {})
        : null
  }
  return {
    nodes: rows,
    version: version?.gitVersion,
    totals,
    problems,
    warnings,
    active: pods?.filter(active).length ?? null,
    pending: pods ? pending : null,
    sampledAt: new Date().toISOString(),
  }
}
async function detail(a) {
  const warnings = []
  const [n, pods, metric] = await Promise.all([
    getNode(a),
    optional(warnings, 'Assigned pods unavailable', podsOn(a)),
    optional(
      warnings,
      'Usage unavailable',
      api(a, metricsPath + '/' + id(a.name)),
    ),
  ])
  return {
    ...describeNode(n, pods && indexPods(pods), metric),
    warnings,
    conditions: n.status?.conditions || [],
    info: n.status?.nodeInfo || {},
    labels: n.metadata.labels || {},
    taints: n.spec?.taints || [],
    pods: pods?.map(podRow) ?? null,
    sampledAt: new Date().toISOString(),
  }
}

function expression(labels, { key, operator, values = [] }) {
  const has = Object.hasOwn(labels, key)
  const value = labels[key]
  switch (operator) {
    case 'In':
      return has && values.includes(value)
    case 'NotIn':
      return !has || !values.includes(value)
    case 'Exists':
      return has
    case 'DoesNotExist':
      return !has
    case 'Gt':
      return has && Number(value) > Number(values[0])
    case 'Lt':
      return has && Number(value) < Number(values[0])
    default:
      return false
  }
}
function tolerates(tolerations, taint) {
  return tolerations.some((t) => {
    if (
      (t.effect && t.effect !== taint.effect) ||
      (t.key && t.key !== taint.key)
    )
      return false
    switch (t.operator || 'Equal') {
      case 'Exists':
        return true
      case 'Equal':
        return (taint.value || '') === (t.value || '')
      case 'Gt':
        return Number(taint.value) > Number(t.value)
      case 'Lt':
        return Number(taint.value) < Number(t.value)
      default:
        return false
    }
  })
}
const required = 'requiredDuringSchedulingIgnoredDuringExecution'
function nodeTerm(term, n) {
  const { matchExpressions = [], matchFields = [] } = term
  return (
    !!(matchExpressions.length + matchFields.length) &&
    matchExpressions.every((e) => expression(n.metadata.labels || {}, e)) &&
    matchFields.every((e) => expression({ 'metadata.name': nameOf(n) }, e))
  )
}
function matchesPeer(term, pod, other) {
  const namespaces = term.namespaces?.length
    ? term.namespaces
    : [pod.metadata.namespace]
  if (!namespaces.includes(other.metadata.namespace)) return false
  const selector = term.labelSelector
  if (!selector) return false
  const labels = other.metadata.labels || {}
  return (
    Object.entries(selector.matchLabels || {}).every(
      ([k, v]) => labels[k] === v,
    ) && (selector.matchExpressions || []).every((e) => expression(labels, e))
  )
}
function peerChecks(pod, nodes, pods, warnings) {
  const checks = []
  const byName = new Map(nodes.map((n) => [nameOf(n), n]))
  for (const kind of ['podAffinity', 'podAntiAffinity']) {
    for (const term of pod.spec.affinity?.[kind]?.[required] || []) {
      if (
        !pods ||
        term.namespaceSelector ||
        term.matchLabelKeys ||
        term.mismatchLabelKeys
      ) {
        warnings.push(
          'Cannot resolve all ' + kind + ' terms with this snapshot.',
        )
        continue
      }
      const key = term.topologyKey
      const domains = new Set()
      for (const p of pods) {
        if (
          !active(p) ||
          p.metadata.uid === pod.metadata.uid ||
          !matchesPeer(term, pod, p)
        )
          continue
        const value = byName.get(p.spec.nodeName)?.metadata.labels?.[key]
        if (value !== undefined) domains.add(value)
      }
      const self = !domains.size && matchesPeer(term, pod, pod)
      checks.push((labels) => {
        const here =
          labels[key] !== undefined &&
          (domains.has(labels[key]) || (kind === 'podAffinity' && self))
        if (here !== (kind === 'podAffinity'))
          return kind + ' unmet at ' + key + ' = ' + (labels[key] ?? 'missing')
      })
    }
  }
  return checks
}

function fit(n, alloc, pod, demand, checks) {
  const row = describeNode(n, alloc)
  const { name, requested, allocatable } = row
  const { spec } = pod,
    labels = n.metadata.labels || {}
  const blockers = [],
    notes = []
  const tolerations = spec.tolerations || []
  if (row.ready !== 'True') notes.push('Ready = ' + row.ready)
  if (row.pressure.length) notes.push(row.pressure.join(', '))
  if (
    row.cordoned &&
    !tolerates(tolerations, {
      key: 'node.kubernetes.io/unschedulable',
      effect: 'NoSchedule',
    })
  )
    blockers.push('Cordoned')
  for (const [key, value] of Object.entries(spec.nodeSelector || {})) {
    if (labels[key] !== value)
      blockers.push(
        key + ' requires ' + value + ' · found ' + (labels[key] ?? 'missing'),
      )
  }
  const terms = spec.affinity?.nodeAffinity?.[required]?.nodeSelectorTerms
  if (terms && !terms.some((t) => nodeTerm(t, n))) {
    const seen = terms.flatMap((t) =>
      (t.matchExpressions || []).map(
        (e) => e.key + '=' + (labels[e.key] ?? 'missing'),
      ),
    )
    blockers.push(
      'Required node affinity mismatch' +
        (seen.length ? ' · ' + [...new Set(seen)].join(', ') : ''),
    )
  }
  for (const check of checks) {
    const reason = check(labels)
    if (reason) blockers.push(reason)
  }
  for (const t of n.spec?.taints || []) {
    if (tolerates(tolerations, t)) continue
    const target = t.effect === 'PreferNoSchedule' ? notes : blockers
    target.push(
      'Untolerated ' + t.key + (t.value ? '=' + t.value : '') + ':' + t.effect,
    )
  }
  const available = {}
  for (const [key, amount] of Object.entries(demand)) {
    if (!requested) continue
    const spare = (allocatable[key] ?? 0) - (requested[key] || 0)
    available[key] = spare
    if (amount > 0 && spare + 1e-9 < amount)
      blockers.push('Insufficient ' + key)
  }
  return {
    name,
    uid: row.uid,
    blockers,
    notes,
    available: requested ? available : null,
  }
}

async function scheduling(a) {
  const ns = '/api/v1/namespaces/' + id(a.namespace)
  const pod = checkUid(a, await api(a, ns + '/pods/' + id(a.name)))
  const warnings = []
  const [nodes, pods, events] = await Promise.all([
    list(a, nodesPath),
    optional(warnings, 'Pod requests unavailable', list(a, podsPath)),
    optional(
      warnings,
      'Events unavailable',
      list(a, ns + '/events', 'involvedObject.uid=' + pod.metadata.uid),
    ),
  ])
  const demand = { cpu: 0, memory: 0, ...requests(pod), pods: 1 }
  const alloc =
    pods && indexPods(pods.filter((p) => p.metadata.uid !== pod.metadata.uid))
  const checks = peerChecks(pod, nodes, pods, warnings)
  const gates = pod.spec.schedulingGates?.map((g) => g.name) ?? []
  const scheduled = condition(pod, 'PodScheduled')
  const evidence = (events || [])
    .filter((e) => /Scheduling|Scheduled/.test(e.reason))
    .map((e) => ({
      reason: e.reason,
      message: e.message,
      time:
        e.series?.lastObservedTime ||
        e.lastTimestamp ||
        e.eventTime ||
        e.metadata?.creationTimestamp,
    }))
    .sort((x, y) => Date.parse(y.time) - Date.parse(x.time))
    .slice(0, 5)
  const { nodeSelector, affinity, tolerations, topologySpreadConstraints } =
    pod.spec
  const constraints = {
    nodeSelector,
    affinity,
    tolerations,
    topologySpreadConstraints,
  }
  return {
    ...ref(pod),
    scheduler: pod.spec.schedulerName || 'default-scheduler',
    assigned: pod.spec.nodeName,
    state: pod.status?.phase,
    reason: scheduled?.reason,
    message: scheduled?.message,
    evidence,
    gates,
    demand,
    constraints,
    nodes: nodes.map((n) => fit(n, alloc, pod, demand, checks)),
    warnings,
    sampledAt: new Date().toISOString(),
    scope:
      'Checks node selectors, required affinity, taints and requested resources. Storage binding, topology spread, reverse anti-affinity, preemption and scheduler plugins can change placement.',
  }
}

async function patchNode(a, n, change) {
  return api(a, nodePath(a), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/merge-patch+json' },
    body: {
      ...change,
      metadata: {
        resourceVersion: n.metadata.resourceVersion,
        ...change.metadata,
      },
    },
  })
}

async function edit(a) {
  const n = await getNode(a)
  let change
  if (['fleet.cordon', 'fleet.uncordon'].includes(a.op))
    change = { spec: { unschedulable: a.op === 'fleet.cordon' } }
  else {
    if (
      !['set', 'remove'].includes(a.action) ||
      typeof a.key !== 'string' ||
      !a.key.trim() ||
      (a.value != null && typeof a.value !== 'string')
    )
      throw Error('Choose set or remove and enter a valid key.')
    const remove = a.action === 'remove'
    if (a.op === 'fleet.label')
      change = {
        metadata: { labels: { [a.key]: remove ? null : a.value || '' } },
      }
    else {
      if (!['NoSchedule', 'PreferNoSchedule', 'NoExecute'].includes(a.effect))
        throw Error('Choose a taint effect.')
      const taints = (n.spec.taints || []).filter(
        (t) => t.key !== a.key || t.effect !== a.effect,
      )
      if (!remove)
        taints.push({ key: a.key, value: a.value || '', effect: a.effect })
      change = { spec: { taints } }
    }
  }
  const updated = await patchNode(a, n, change)
  return {
    name: nameOf(updated),
    resourceVersion: updated.metadata.resourceVersion,
    cordoned: !!updated.spec?.unschedulable,
  }
}

async function drain(a) {
  const n = await getNode(a)
  if (!n.spec?.unschedulable)
    await patchNode(a, n, { spec: { unschedulable: true } })
  const result = {
    name: a.name,
    cordoned: true,
    accepted: [],
    blocked: [],
    skipped: [],
    remaining: null,
  }
  let pods
  try {
    pods = await podsOn(a)
  } catch (e) {
    throw Error('Node cordoned. Cannot list pods. ' + e.message)
  }
  for (const p of pods) {
    const skip = eviction(p, a.allowEmptyDir === true)
    if (skip) {
      result.skipped.push({ ...ref(p), reason: skip })
      continue
    }
    const { name, uid, namespace } = ref(p)
    try {
      if (!uid) throw Error('Missing pod UID.')
      await api(
        a,
        '/api/v1/namespaces/' +
          id(namespace) +
          '/pods/' +
          id(name) +
          '/eviction',
        {
          method: 'POST',
          body: {
            apiVersion: 'policy/v1',
            kind: 'Eviction',
            metadata: { name, namespace },
            deleteOptions: { preconditions: { uid } },
          },
        },
      )
      result.accepted.push(ref(p))
    } catch (e) {
      result.blocked.push({
        ...ref(p),
        reason: e.message,
        statusCode: e.statusCode,
      })
    }
  }
  try {
    result.remaining = (await podsOn(a))
      .filter(
        (p) =>
          !['DaemonSet', 'Static pod', 'Finished'].includes(eviction(p, false)),
      )
      .map(ref)
  } catch (e) {
    result.warning = 'Could not verify remaining pods. ' + e.message
  }
  return result
}

export async function fleet(a) {
  switch (a.op) {
    case 'fleet.summary':
      return summary(a)
    case 'fleet.node':
      return detail(a)
    case 'fleet.scheduling':
      return scheduling(a)
    case 'fleet.cordon':
    case 'fleet.uncordon':
    case 'fleet.taint':
    case 'fleet.label':
      return edit(a)
    case 'fleet.drain':
      return drain(a)
    default:
      throw Error('Unknown fleet operation.')
  }
}
