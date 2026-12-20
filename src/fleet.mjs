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
  batchSize: {
    type: 'integer',
    minimum: 1,
    maximum: 20,
    description: 'Maximum evictions for this call. Defaults to 20.',
  },
  timeoutSeconds: {
    type: 'integer',
    minimum: 1,
    maximum: 15,
    description:
      'Deadline for the whole batch, including verification. Defaults to 15 seconds.',
  },
  resume: {
    type: 'object',
    additionalProperties: false,
    description:
      'Pass the previous result’s resume object unchanged, with the same context, node and emptyDir choice. Only unattempted UIDs are eligible.',
    required: ['context', 'name', 'uid', 'allowEmptyDir', 'pending'],
    properties: {
      context: { type: 'string' },
      name: { type: 'string' },
      uid: { type: 'string', minLength: 1 },
      allowEmptyDir: { type: 'boolean' },
      pending: {
        type: 'array',
        items: { type: 'string', minLength: 1 },
        minItems: 1,
      },
    },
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
    'Read scheduler events, preemption evidence and referenced Volcano queues. Compare requests, affinity, topology spread and storage constraints using a local snapshot. Placement remains the scheduler’s decision.',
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
    'Cordon and request one bounded batch of policy/v1 evictions. Continue with resume if present. Inspect blocked, unknown and remaining pods with keel_fleet_node before retrying. No forced deletes.',
    node,
    ['uid', 'allowEmptyDir', 'batchSize', 'timeoutSeconds', 'resume'],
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
// A credential helper can outlive an HTTP timeout. Race the full call, and
// propagate the same signal through authentication and the transport.
function deadline(input, ms) {
  const limit = AbortSignal.timeout(ms)
  return input.signal instanceof AbortSignal
    ? AbortSignal.any([input.signal, limit])
    : limit
}
async function request(a, path, options = {}) {
  const signal = a.signal
  if (!signal) return api(a, path, options)
  signal.throwIfAborted()
  let interrupted
  const stop = new Promise((_, reject) => {
    interrupted = () => reject(signal.reason)
    signal.addEventListener('abort', interrupted, { once: true })
  })
  try {
    return await Promise.race([api(a, path, { ...options, signal }), stop])
  } finally {
    signal.removeEventListener('abort', interrupted)
  }
}
async function list(a, path, fieldSelector, project) {
  const result = []
  const query = new URLSearchParams({ limit: '500' })
  if (fieldSelector) query.set('fieldSelector', fieldSelector)
  do {
    const page = await request(a, path + '?' + query)
    if (!Array.isArray(page?.items)) throw Error('Expected a Kubernetes list.')
    for (const item of page.items) {
      const value = project ? project(item) : item
      if (value) result.push(value)
    }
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
const getNode = async (a) => checkUid(a, await request(a, nodePath(a)))
const podsOn = (a, project) =>
  list(
    a,
    podsPath,
    'spec.nodeName=' + id(a.name),
    (p) => p.spec.nodeName === a.name && project(p),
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
  if (p.metadata.annotations?.['kubernetes.io/config.mirror'] != null)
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
    const name = p.node
    if (!name || ['Failed', 'Succeeded'].includes(p.state)) continue
    if (!map.has(name)) map.set(name, { pods: 0, cpu: 0, memory: 0 })
    const total = map.get(name)
    total.pods++
    add(total, p.requests)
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
    list(a, nodesPath, null, compactNode),
    optional(
      warnings,
      'Pod list unavailable',
      list(a, podsPath, 'status.phase!=Succeeded', podRow),
    ),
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
    if (p.state === 'Succeeded' || p.reason === 'Terminating') continue
    if (p.state === 'Pending') pending++
    if (p.reason !== 'Running') problems.push(p)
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
    active:
      pods?.filter((p) => !['Failed', 'Succeeded'].includes(p.state)).length ??
      null,
    pending: pods ? pending : null,
    sampledAt: new Date().toISOString(),
  }
}
async function detail(a) {
  const warnings = []
  const [n, pods, metric] = await Promise.all([
    getNode(a),
    optional(warnings, 'Assigned pods unavailable', podsOn(a, podRow)),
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
    pods,
    sampledAt: new Date().toISOString(),
  }
}

function compareInteger(value, operator, other) {
  const valid = (v) => typeof v === 'string' && /^[-+]?\d+$/.test(v)
  if (!valid(value) || !valid(other)) return false
  return operator === 'Gt'
    ? BigInt(value) > BigInt(other)
    : BigInt(value) < BigInt(other)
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
    case 'Lt':
      return has && compareInteger(value, operator, values[0])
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
      case 'Lt':
        return compareInteger(taint.value, t.operator, t.value)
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
function selectorMatches(selector, labels = {}) {
  return (
    !!selector &&
    Object.entries(selector.matchLabels || {}).every(
      ([k, v]) => labels[k] === v,
    ) &&
    (selector.matchExpressions || []).every((e) => expression(labels, e))
  )
}
function matchesLabels(term, owner, other) {
  const source = owner.metadata.labels || {}
  const target = other.metadata.labels || {}
  return (
    selectorMatches(term.labelSelector, target) &&
    (term.matchLabelKeys || []).every(
      (k) => !Object.hasOwn(source, k) || source[k] === target[k],
    ) &&
    (term.mismatchLabelKeys || []).every(
      (k) => !Object.hasOwn(source, k) || source[k] !== target[k],
    )
  )
}

const affinityTerms = (p, kind) => p.spec.affinity?.[kind]?.[required] || []
async function peerChecks(a, pod, nodes, pods, warnings) {
  if (!pods) return []
  const affinity = affinityTerms(pod, 'podAffinity')
  const anti = affinityTerms(pod, 'podAntiAffinity')
  const byName = new Map(nodes.map((n) => [nameOf(n), n.metadata.labels || {}]))
  const needsNamespace = (t) =>
    t.namespaceSelector &&
    (t.namespaceSelector.matchExpressions?.length ||
      Object.keys(t.namespaceSelector.matchLabels || {}).length)
  let ns
  if (
    [...affinity, ...anti].some(needsNamespace) ||
    pods.some((p) => affinityTerms(p, 'podAntiAffinity').some(needsNamespace))
  ) {
    const entries = await optional(
      warnings,
      'Namespace labels unavailable for affinity',
      list(a, '/api/v1/namespaces', null, (n) => [
        nameOf(n),
        n.metadata.labels || {},
      ]),
    )
    ns = new Map(entries || [])
  }
  const matches = (term, owner, other) => {
    if (!matchesLabels(term, owner, other)) return false
    const name = other.metadata.namespace
    if (term.namespaces?.includes(name)) return true
    if (!term.namespaceSelector)
      return !term.namespaces?.length && owner.metadata.namespace === name
    if (needsNamespace(term) && !ns?.has(name)) return null
    return selectorMatches(term.namespaceSelector, ns?.get(name))
  }
  const domains = affinity.map(() => new Set())
  const excluded = new Map()
  let incomplete = false
  function exclude(term, labels, reason) {
    const key = term.topologyKey
    if (!Object.hasOwn(labels, key)) return
    if (!excluded.has(key)) excluded.set(key, new Map())
    const values = excluded.get(key)
    if (!values.has(labels[key])) values.set(labels[key], reason)
  }
  for (const p of pods) {
    const labels = byName.get(p.node)
    if (!labels) continue
    if (affinity.length) {
      // The same existing peer must satisfy all required affinity selectors.
      const tests = affinity.map((t) => matches(t, pod, p))
      if (tests.includes(null)) incomplete = true
      if (tests.every(Boolean))
        affinity.forEach(({ topologyKey: key }, i) => {
          if (Object.hasOwn(labels, key)) domains[i].add(labels[key])
        })
    }
    for (const term of anti) {
      const match = matches(term, pod, p)
      if (match == null) incomplete = true
      if (match) exclude(term, labels, 'Required pod anti-affinity')
    }
    for (const term of affinityTerms(p, 'podAntiAffinity')) {
      const match = matches(term, p, pod)
      if (match == null) incomplete = true
      if (match)
        exclude(
          term,
          labels,
          'Required anti-affinity on ' + p.metadata.namespace + '/' + nameOf(p),
        )
    }
  }
  const self = affinity.map((t) => matches(t, pod, pod))
  if (self.includes(null)) incomplete = true
  const first = domains.every((set) => !set.size) && self.every(Boolean)
  if (incomplete)
    warnings.push(
      'Some affinity terms could not be checked against namespace labels.',
    )
  const checks = []
  if (!incomplete)
    affinity.forEach(({ topologyKey: key }, i) => {
      checks.push((labels) => {
        if (
          !Object.hasOwn(labels, key) ||
          (!first && !domains[i].has(labels[key]))
        )
          return (
            'Required pod affinity unmet at ' +
            key +
            ' = ' +
            (labels[key] ?? 'missing')
          )
      })
    })
  for (const [key, values] of excluded)
    checks.push((labels) => {
      const reason = values.get(labels[key])
      if (reason) return reason + ' · ' + key + '=' + labels[key]
    })
  return checks
}

function spreadChecks(pod, nodes, pods) {
  const spec = pod.spec
  const hard = (spec.topologySpreadConstraints || []).filter(
    (c) => c.whenUnsatisfiable === 'DoNotSchedule',
  )
  if (!hard.length || !pods) return []
  const allKeys = nodes.filter((n) =>
    hard.every((c) => n.metadata.labels?.[c.topologyKey] !== undefined),
  )
  return hard.map((c) => {
    const key = c.topologyKey
    const domains = new Map(),
      counts = new Map()
    const terms = spec.affinity?.nodeAffinity?.[required]?.nodeSelectorTerms
    for (const n of allKeys) {
      const labels = n.metadata.labels
      if (
        c.nodeAffinityPolicy !== 'Ignore' &&
        (!Object.entries(spec.nodeSelector || {}).every(
          ([k, v]) => labels[k] === v,
        ) ||
          (terms && !terms.some((t) => nodeTerm(t, n))))
      )
        continue
      if (
        c.nodeTaintsPolicy === 'Honor' &&
        (n.spec?.taints || []).some(
          (t) =>
            t.effect !== 'PreferNoSchedule' &&
            !tolerates(spec.tolerations || [], t),
        )
      )
        continue
      domains.set(nameOf(n), labels[key])
      counts.set(labels[key], 0)
    }
    for (const p of pods) {
      if (
        p.metadata.namespace !== pod.metadata.namespace ||
        p.metadata.deletionTimestamp ||
        !matchesLabels(c, pod, p)
      )
        continue
      const domain = domains.get(p.node)
      if (domain !== undefined) counts.set(domain, counts.get(domain) + 1)
    }
    const min =
      counts.size < (c.minDomains || 1) ? 0 : Math.min(...counts.values())
    const own = matchesLabels(c, pod, pod) ? 1 : 0
    return (labels, n) => {
      if (labels[key] === undefined)
        return 'Missing topology spread label ' + key
      if (!domains.has(nameOf(n))) return
      const skew = counts.get(labels[key]) + own - min
      if (skew > c.maxSkew)
        return (
          'Topology spread · ' +
          key +
          '=' +
          labels[key] +
          ' · skew ' +
          skew +
          ' exceeds ' +
          c.maxSkew
        )
    }
  })
}

function fit(n, alloc, pod, demand, checks, incomplete) {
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
    const reason = check(labels, n, notes)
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
  if (!n.status?.allocatable) notes.push('Allocatable resources unknown')
  for (const [key, amount] of Object.entries(demand)) {
    if (!requested || !n.status?.allocatable) continue
    if (allocatable[key] == null && ['cpu', 'memory', 'pods'].includes(key)) {
      notes.push('Unknown allocatable ' + key)
      continue
    }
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
    available: requested && n.status?.allocatable ? available : null,
    assessment: blockers.length
      ? 'conflict'
      : incomplete || notes.length || !requested
        ? 'unknown'
        : 'no-conflict',
  }
}

async function storageChecks(a, pod, warnings) {
  const names = new Set()
  for (const v of pod.spec.volumes || []) {
    if (v.persistentVolumeClaim) names.add(v.persistentVolumeClaim.claimName)
    if (v.ephemeral) names.add(nameOf(pod) + '-' + v.name)
  }
  const claims = [],
    checks = [],
    classes = new Map()
  const queue = Array.from(names)
  async function inspect() {
    while (queue.length) {
      const name = queue.shift()
      const row = { name }
      claims.push(row)
      try {
        const pvc = await request(
          a,
          '/api/v1/namespaces/' +
            id(a.namespace) +
            '/persistentvolumeclaims/' +
            id(name),
        )
        row.uid = pvc.metadata.uid
        row.phase = pvc.status?.phase
        row.storageClass = pvc.spec.storageClassName
        row.volume = pvc.spec.volumeName
        row.selectedNode =
          pvc.metadata.annotations?.['volume.kubernetes.io/selected-node']
        if (pvc.metadata.deletionTimestamp || row.phase === 'Lost') {
          row.issue = pvc.metadata.deletionTimestamp
            ? 'Claim is terminating'
            : 'Claim has lost its volume'
          continue
        }
        if (row.volume) {
          const pv = await request(
            a,
            '/api/v1/persistentvolumes/' + id(row.volume),
          )
          const bound = pv.spec.claimRef
          if (
            (bound?.uid && bound.uid !== row.uid) ||
            (bound && (bound.name !== name || bound.namespace !== a.namespace))
          ) {
            row.issue = 'Volume refers to a different claim'
            continue
          }
          if (
            row.phase !== 'Bound' ||
            !bound?.uid ||
            pv.metadata?.deletionTimestamp
          )
            row.issue = 'Binding is incomplete or the volume is terminating'
          row.nodeAffinity = pv.spec.nodeAffinity?.required
          const terms = row.nodeAffinity?.nodeSelectorTerms
          if (terms)
            checks.push((labels, n) => {
              if (!terms.some((t) => nodeTerm(t, n)))
                return (
                  'PV ' + row.volume + ' node affinity mismatch · PVC ' + name
                )
            })
          continue
        }
        if (row.storageClass) {
          if (!classes.has(row.storageClass))
            classes.set(
              row.storageClass,
              request(
                a,
                '/apis/storage.k8s.io/v1/storageclasses/' +
                  id(row.storageClass),
              ),
            )
          const storage = await classes.get(row.storageClass)
          row.bindingMode = storage.volumeBindingMode || 'Immediate'
          row.allowedTopologies = storage.allowedTopologies
        }
        if (row.bindingMode !== 'WaitForFirstConsumer') {
          row.issue = 'Unbound claim requires binding before placement'
          continue
        }
        row.issue = 'Waiting for volume selection or provisioning'
        // A pre-existing PV can still bind outside dynamic provisioning topology.
        checks.push((labels, n, notes) => {
          if (row.selectedNode && row.selectedNode !== nameOf(n))
            notes.push(
              'PVC ' +
                name +
                ' selected ' +
                row.selectedNode +
                ' for provisioning',
            )
          if (
            row.allowedTopologies?.length &&
            !row.allowedTopologies.some(
              (t) =>
                t.matchLabelExpressions?.length &&
                t.matchLabelExpressions.every((e) =>
                  e.values.includes(labels[e.key]),
                ),
            )
          )
            notes.push('PVC ' + name + ' outside dynamic provisioning topology')
        })
      } catch (e) {
        row.issue = 'Could not verify binding'
        warnings.push('PVC ' + name + ' · ' + e.message)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, inspect))
  return { claims, checks }
}

function eventRow(e, object) {
  return {
    object,
    reason: e.reason,
    message: e.message,
    reporter:
      e.reportingController || e.reportingComponent || e.source?.component,
    time:
      e.series?.lastObservedTime ||
      e.lastTimestamp ||
      e.eventTime ||
      e.metadata?.creationTimestamp,
  }
}
async function relatedEvents(a, kind, obj, warnings) {
  const { name, namespace, uid } = obj.metadata
  if (!uid) return []
  const path = namespace ? '/api/v1/namespaces/' + id(namespace) : '/api/v1'
  return (
    (await optional(
      warnings,
      kind + ' events unavailable',
      list(
        a,
        path + '/events',
        'involvedObject.uid=' + uid,
        (e) =>
          (!e.involvedObject?.uid || e.involvedObject.uid === uid) &&
          eventRow(e, kind + '/' + name),
      ),
    )) || []
  )
}

async function volcanoEvidence(a, pod, warnings) {
  const annotations = pod.metadata.annotations || {}
  const groupName =
    annotations['scheduling.k8s.io/group-name'] ||
    annotations['scheduling.volcano.sh/group-name']
  const queueName = annotations['scheduling.volcano.sh/queue-name']
  if (
    !/volcano/i.test(pod.spec.schedulerName) &&
    !queueName &&
    !annotations['scheduling.volcano.sh/group-name']
  )
    return
  const root = '/apis/scheduling.volcano.sh/v1beta1'
  const namespaced = root + '/namespaces/' + id(a.namespace)
  const result = { events: [] }
  async function inspect(kind, path, name) {
    try {
      const obj = await request(a, path + '/' + id(name))
      result.events.push(...(await relatedEvents(a, kind, obj, warnings)))
      return obj
    } catch (e) {
      warnings.push(kind + ' ' + name + ' unavailable · ' + e.message)
    }
  }
  let queue = queueName
  if (groupName) {
    const group = await inspect(
      'PodGroup',
      namespaced + '/podgroups',
      groupName,
    )
    const status = group?.status
    result.podGroup = {
      name: groupName,
      phase: status?.phase,
      minMember: group?.spec?.minMember,
      running: status?.running,
      conditions: status?.conditions?.map(
        ({ type, status, reason, message }) => ({
          type,
          status,
          reason,
          message,
        }),
      ),
    }
    queue = group?.spec?.queue || queue
  }
  if (queue) {
    const local = queue.startsWith('namespace/')
    const obj = local
      ? await inspect(
          'NamespaceQueue',
          namespaced + '/namespacequeues',
          queue.slice(10),
        )
      : await inspect('Queue', root + '/queues', queue)
    const status = obj?.status
    result.queue = {
      name: queue,
      state: status?.state,
      pending: status?.pending,
      running: status?.running,
      allocated: status?.allocated,
      capability: obj?.spec?.capability,
    }
  } else warnings.push('No Volcano queue reference found for this pod.')
  return result
}

function compactNode(n) {
  const { labels, name, uid } = n.metadata
  const { capacity, allocatable, conditions, nodeInfo } = n.status || {}
  return {
    metadata: { labels, name, uid },
    spec: n.spec,
    status: { capacity, allocatable, conditions, nodeInfo },
  }
}
function assignedPeer(p) {
  if (!active(p) || !p.spec.nodeName) return
  const { labels, deletionTimestamp } = p.metadata
  return {
    metadata: { ...ref(p), labels, deletionTimestamp },
    node: p.spec.nodeName,
    spec: { affinity: { podAntiAffinity: p.spec.affinity?.podAntiAffinity } },
    requests: requests(p),
  }
}

async function scheduling(input) {
  const a = { ...input, signal: deadline(input, 30000) }
  const ns = '/api/v1/namespaces/' + id(a.namespace)
  const pod = checkUid(a, await request(a, ns + '/pods/' + id(a.name)))
  const warnings = []
  const scheduler = pod.spec.schedulerName || 'default-scheduler'
  const [nodes, pods, events, storage, volcano] = await Promise.all([
    optional(
      warnings,
      'Node list unavailable',
      list(a, nodesPath, null, compactNode),
    ),
    optional(
      warnings,
      'Assigned pods unavailable',
      list(
        a,
        podsPath,
        'spec.nodeName!=,status.phase!=Succeeded,status.phase!=Failed',
        (p) => p.metadata.uid !== pod.metadata.uid && assignedPeer(p),
      ),
    ),
    relatedEvents(a, 'Pod', pod, warnings),
    storageChecks(a, pod, warnings),
    volcanoEvidence(a, pod, warnings),
  ])
  const demand = { cpu: 0, memory: 0, ...requests(pod), pods: 1 }
  const alloc = pods && indexPods(pods)
  const checks = [
    ...(await peerChecks(a, pod, nodes || [], pods, warnings)),
    ...spreadChecks(pod, nodes || [], pods),
    ...storage.checks,
  ]
  const gates = pod.spec.schedulingGates?.map((g) => g.name) ?? []
  const scheduled = condition(pod, 'PodScheduled')
  const evidence = [
    ...events.filter(
      (e) =>
        e.reporter === scheduler ||
        /schedul|preempt|nominat|podgroup|queue|gang|volum|mount|attach|bind/i.test(
          e.reason,
        ),
    ),
    ...(volcano?.events || []),
  ]
    .sort((x, y) => Date.parse(y.time) - Date.parse(x.time))
    .slice(0, 20)
  const {
    nodeSelector,
    affinity,
    tolerations,
    topologySpreadConstraints,
    priority,
    priorityClassName,
    preemptionPolicy,
  } = pod.spec
  if (pod.spec.resourceClaims?.length)
    warnings.push(
      'Dynamic resource allocations require scheduler and driver checks.',
    )
  const incomplete = !!(
    warnings.length ||
    scheduler !== 'default-scheduler' ||
    gates.length ||
    storage.claims.some((c) => c.issue)
  )
  return {
    ...ref(pod),
    scheduler,
    assigned: pod.spec.nodeName,
    state: pod.status?.phase,
    reason: scheduled?.reason,
    message: scheduled?.message,
    podGroup: volcano?.podGroup,
    queue: volcano?.queue,
    claims: storage.claims,
    preemption: {
      priority,
      priorityClassName,
      policy: preemptionPolicy,
      nominatedNode: pod.status?.nominatedNodeName,
      reported:
        evidence.some((e) => /preempt/i.test(e.reason + ' ' + e.message)) ||
        /preempt/i.test(scheduled?.message),
    },
    evidence,
    gates,
    demand,
    constraints: {
      nodeSelector,
      affinity,
      tolerations,
      topologySpreadConstraints,
    },
    nodes: (nodes || []).map((n) =>
      fit(n, alloc, pod, demand, checks, incomplete),
    ),
    warnings,
    sampledAt: new Date().toISOString(),
    scope:
      'Local checks compare requests, selectors, required affinity, taints, hard spread rules and volume constraints. Scheduler plugins, provisioning and preemption can change placement.',
  }
}

async function patchNode(a, n, change) {
  return request(a, nodePath(a), {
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

function drainScope(a) {
  const { resume, batchSize = 20, timeoutSeconds = 15 } = a
  if (
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 20 ||
    !Number.isInteger(timeoutSeconds) ||
    timeoutSeconds < 1 ||
    timeoutSeconds > 15
  )
    throw Error('Choose 1–20 pods and a deadline of 1–15 seconds.')
  const scope = {
    context: a.context,
    name: a.name,
    allowEmptyDir: a.allowEmptyDir === true,
  }
  if (
    resume != null &&
    (Object.keys(scope).some((k) => resume[k] !== scope[k]) ||
      !resume.uid ||
      (a.uid && resume.uid !== a.uid) ||
      !Array.isArray(resume.pending) ||
      !resume.pending.length ||
      resume.pending.some((v) => typeof v !== 'string' || !v))
  )
    throw Error(
      'Resume requires the same context, node, UID and emptyDir choice.',
    )
  return { scope, batchSize, timeoutMs: timeoutSeconds * 1000 }
}

async function evict(a, pod, result) {
  const { name, namespace, uid } = pod
  try {
    await request(
      a,
      '/api/v1/namespaces/' + id(namespace) + '/pods/' + id(name) + '/eviction',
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
    result.accepted.push(pod)
  } catch (e) {
    // The API might have committed a write even if the response was lost.
    const refused =
      e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 408
    result[refused ? 'blocked' : 'unknown'].push({
      ...pod,
      reason: a.signal.aborted
        ? 'Request interrupted. Verify this UID before retrying.'
        : e.message,
      statusCode: e.statusCode,
    })
  }
}

async function drain(input) {
  const { scope, batchSize, timeoutMs } = drainScope(input)
  const end = performance.now() + timeoutMs
  const writeEnd = end - timeoutMs * 0.2
  const verify = { ...input, signal: deadline(input, timeoutMs) }
  const a = {
    ...input,
    uid: input.resume?.uid || input.uid,
    signal: deadline(input, Math.floor(timeoutMs * 0.8)),
  }
  const n = await getNode(a)
  const uid = n.metadata.uid
  if (!uid || !n.metadata.resourceVersion)
    throw Error('Missing node UID or resource version.')
  if (a.resume && !n.spec?.unschedulable)
    throw Error('Node was uncordoned. Review it before starting a new drain.')
  const result = {
    name: a.name,
    uid,
    cordoned: !!n.spec?.unschedulable,
    accepted: [],
    blocked: [],
    unknown: [],
    skipped: [],
    remaining: null,
    resume: a.resume || null,
    partial: true,
  }
  if (!result.cordoned) {
    try {
      if (performance.now() >= writeEnd) throw Error('Deadline reached.')
      const updated = await patchNode(a, n, { spec: { unschedulable: true } })
      if (updated?.metadata?.uid !== uid || !updated.spec?.unschedulable)
        throw Error('Cordon was not confirmed by the API.')
      result.cordoned = true
    } catch (e) {
      result.cordoned = null
      result.warning =
        'Cordon unconfirmed. No evictions requested. ' + e.message
      return result
    }
  }
  const pending = a.resume && new Set(a.resume.pending)
  const eligible = []
  try {
    const candidates = await podsOn(a, (p) => ({
      item: ref(p),
      reason:
        eviction(p, scope.allowEmptyDir) ||
        (!p.metadata.uid && 'Missing pod UID'),
    }))
    for (const { item, reason } of candidates) {
      if (pending && !pending.delete(item.uid)) continue
      if (reason) result.skipped.push({ ...item, reason })
      else eligible.push(item)
    }
    if (pending?.size) result.noLongerAssigned = [...pending]
    if (eligible.length) {
      const current = await getNode({ ...a, uid })
      if (!current.spec?.unschedulable) {
        result.cordoned = false
        result.warning = 'Node was uncordoned. No evictions requested.'
        return result
      }
    }
  } catch (e) {
    result.warning =
      'Could not verify node and assigned pods. No evictions requested. ' +
      e.message
    return result
  }
  // No background job. Every call settles at most four in-flight writes at a
  // time, and new Pods never join a resumed drain via a reused name.
  let next = 0
  async function worker() {
    while (
      next < Math.min(eligible.length, batchSize) &&
      !a.signal.aborted &&
      performance.now() < writeEnd
    )
      await evict(a, eligible[next++], result)
  }
  await Promise.all(Array.from({ length: 4 }, worker))
  result.resume =
    next < eligible.length
      ? { ...scope, uid, pending: eligible.slice(next).map((p) => p.uid) }
      : null
  const warnings = []
  if (input.signal?.aborted)
    warnings.push('Batch cancelled. No further evictions will be sent.')
  else if (a.signal.aborted || performance.now() >= writeEnd)
    warnings.push('Batch deadline reached. No further evictions will be sent.')
  if (result.unknown.length)
    warnings.push(
      'Verify uncertain requests against the cluster before retrying.',
    )
  try {
    if (performance.now() >= end) throw Error('Deadline reached.')
    result.remaining = await podsOn(
      verify,
      (p) =>
        !['DaemonSet', 'Static pod', 'Finished'].includes(eviction(p, false)) &&
        ref(p),
    )
  } catch (e) {
    warnings.push('Could not verify remaining pods. ' + e.message)
  }
  if (warnings.length) result.warning = warnings.join(' ')
  result.partial = !!(
    result.resume ||
    result.unknown.length ||
    result.blocked.length ||
    result.remaining === null ||
    result.remaining.length
  )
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
