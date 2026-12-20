import { api, pathFor, resources } from './client.mjs'
import { cluster } from './cluster.mjs'

const gateway = 'gateway.networking.k8s.io'
const snapshotGroup = 'snapshot.storage.k8s.io'
const snapshots = 'volumesnapshots.' + snapshotGroup
const claims = 'persistentvolumeclaims'
const classes = 'storageclasses.storage.k8s.io'
const common = ['context', 'namespace', 'name']
export const fields = {
  objectVersion: {
    type: 'string',
    description:
      'Exact claim or snapshot resourceVersion from topology.storage.',
  },
  capacity: {
    type: 'string',
    description:
      'New storage request as a Kubernetes quantity, for example 20Gi.',
  },
  snapshotName: { type: 'string', description: 'New VolumeSnapshot name.' },
  snapshotClass: {
    type: 'string',
    description: 'VolumeSnapshotClass. Omit for driver default.',
  },
  claimName: {
    type: 'string',
    description: 'Name of a new PVC in the same namespace.',
  },
  storageClass: {
    type: 'string',
    description:
      'StorageClass for the restored claim. Omit for cluster default.',
  },
  accessMode: {
    type: 'string',
    description:
      'ReadWriteOnce (default), ReadWriteMany, ReadOnlyMany, or ReadWriteOncePod.',
  },
  volumeMode: { type: 'string', description: 'Filesystem (default) or Block.' },
}
export const tools = [
  [
    'topology.network',
    'Map declared Ingress and Gateway routes to Services, EndpointSlices, pods and selecting NetworkPolicies. Includes controller conditions, not connectivity probes.',
    ['context'],
    ['namespace'],
    false,
  ],
  [
    'topology.storage',
    'Trace PVCs to volumes, storage classes, pods and snapshots. Capacity values describe provisioning, not filesystem usage.',
    ['context'],
    ['namespace'],
    false,
  ],
  [
    'topology.expand',
    'Increase storage requested by the named bound PVC. Optional uid checks the selected claim.',
    [...common, 'capacity'],
    ['uid', 'objectVersion'],
    true,
  ],
  [
    'topology.snapshot',
    'Create a VolumeSnapshot of the named bound PVC.',
    [...common, 'snapshotName'],
    ['uid', 'objectVersion', 'snapshotClass'],
    true,
  ],
  [
    'topology.restore',
    'Create a new PVC from a ready VolumeSnapshot named by name. Choose the matching volume mode and a compatible storage class.',
    [...common, 'claimName', 'capacity'],
    ['uid', 'objectVersion', 'storageClass', 'accessMode', 'volumeMode'],
    true,
  ],
]

const id = (o) => ({
  name: o.metadata.name,
  namespace: o.metadata.namespace || '',
  uid: o.metadata.uid,
})
const key = (ns, name) => (ns || '') + '/' + name
const group = (rows, fn) => {
  const map = new Map()
  for (const row of rows) {
    const k = fn(row)
    if (!map.has(k)) map.set(k, [])
    map.get(k).push(row)
  }
  return map
}
const keyOf = (o) => key(o.namespace, o.name)
const index = (rows) => new Map(rows.map((o) => [keyOf(o), o]))
const conditions = (rows) =>
  (rows || []).map(({ type, status, reason, message, observedGeneration }) => ({
    type,
    status,
    reason,
    message,
    observedGeneration,
  }))
const podRef = (p) => ({
  ...id(p),
  node: p.spec?.nodeName,
  phase: p.status?.phase,
  ready: p.status?.conditions?.find((c) => c.type === 'Ready')?.status,
})
const routes = [
  'httproutes',
  'grpcroutes',
  'tlsroutes',
  'tcproutes',
  'udproutes',
].map((t) => t + '.' + gateway)
const gates = 'gateways.' + gateway
const sliceKind = 'endpointslices.discovery.k8s.io'
const ingress = 'ingresses.networking.k8s.io'
const policies = 'networkpolicies.networking.k8s.io'
const snapClasses = 'volumesnapshotclasses.' + snapshotGroup

// Discover optional APIs before listing. A denied or degraded group never
// turns a partial view into an assertion that a path or volume is missing.
async function collect(a, kinds, required) {
  const known = new Set((await resources(a)).map((d) => d.resource))
  const data = {},
    warnings = []
  await Promise.all(
    kinds.map(async (kind) => {
      data[kind] = []
      if (!known.has(kind)) {
        if (required.includes(kind)) warnings.push(kind + ' · API unavailable')
        return
      }
      try {
        data[kind] = await cluster({
          op: 'list',
          context: a.context,
          config: a.config,
          namespace: a.namespace,
          kind,
        })
      } catch (e) {
        warnings.push(kind + ' · ' + e.message)
      }
    }),
  )
  return { data, warnings, known }
}
function selected(selector, labels = {}) {
  if (!selector) return false
  const has = (k) => Object.hasOwn(labels, k)
  return (
    Object.entries(selector.matchLabels || {}).every(
      ([k, v]) => has(k) && labels[k] === v,
    ) &&
    (selector.matchExpressions || []).every(
      ({ key, operator, values = [] }) => {
        switch (operator) {
          case 'Exists':
            return has(key)
          case 'DoesNotExist':
            return !has(key)
          case 'In':
            return has(key) && values.includes(labels[key])
          case 'NotIn':
            return !has(key) || !values.includes(labels[key])
          default:
            return false
        }
      },
    )
  )
}
function routing(data) {
  const gateways = index(
    data[gates].map((g) => ({
      ...id(g),
      gatewayClass: g.spec?.gatewayClassName,
      addresses: g.status?.addresses?.map((a) => a.value) || [],
      listeners: (g.spec?.listeners || []).map(
        ({ name, port, protocol, hostname }) => ({
          name,
          port,
          protocol,
          hostname,
        }),
      ),
      conditions: conditions(g.status?.conditions),
    })),
  )
  const paths = []
  for (const route of data[ingress]) {
    const add = (b, host, path, pathType) => {
      if (!b?.service) return
      paths.push({
        ...id(route),
        kind: 'Ingress',
        resource: ingress,
        hosts: [host || '*'],
        matches: [{ path: { value: path || '/', type: pathType } }],
        service: b.service.name,
        namespaceRef: route.metadata.namespace,
        port: b.service.port?.number ?? b.service.port?.name,
        ingressClass: route.spec.ingressClassName,
        addresses: (route.status?.loadBalancer?.ingress || []).map(
          (x) => x.ip || x.hostname,
        ),
      })
    }
    add(route.spec?.defaultBackend, '*', 'Default backend')
    for (const rule of route.spec?.rules || [])
      for (const path of rule.http?.paths || [])
        add(path.backend, rule.host, path.path, path.pathType)
  }
  for (const resource of routes)
    for (const route of data[resource]) {
      const namespace = route.metadata.namespace
      const parents = (route.spec?.parentRefs || []).map((ref) => {
        const ns = ref.namespace || namespace
        const kind = ref.kind || 'Gateway'
        const gate =
          kind === 'Gateway' && (ref.group ?? gateway) === gateway
            ? gateways.get(key(ns, ref.name))
            : null
        const status = (route.status?.parents || []).filter(
          ({ parentRef: p }) =>
            p?.name === ref.name &&
            (p.namespace || namespace) === ns &&
            (p.kind || 'Gateway') === kind &&
            (p.group ?? gateway) === (ref.group ?? gateway) &&
            p.sectionName === ref.sectionName &&
            p.port === ref.port,
        )
        return {
          name: ref.name,
          namespace: ns,
          kind,
          section: ref.sectionName,
          port: ref.port,
          gateway: gate,
          conditions: status.flatMap((p) => conditions(p.conditions)),
        }
      })
      for (const rule of route.spec?.rules || [])
        for (const back of rule.backendRefs || []) {
          if ((back.kind || 'Service') !== 'Service' || back.group) continue
          // Avoid header values or URL query data in evidence.
          paths.push({
            ...id(route),
            kind: route.kind,
            resource,
            hosts: route.spec.hostnames || [],
            matches: (rule.matches || []).map(({ path, method }) => ({
              path,
              method,
            })),
            parents,
            service: back.name,
            namespaceRef: back.namespace || namespace,
            port: back.port,
            weight: back.weight ?? 1,
          })
        }
    }
  return { paths, gateways: [...gateways.values()] }
}
async function network(a) {
  const primary = ['services', 'pods', sliceKind, ingress, policies]
  const { data, warnings, known } = await collect(
    a,
    [...primary, gates, ...routes],
    primary,
  )
  const { paths, gateways } = routing(data)
  const byService = group(paths, (r) => key(r.namespaceRef, r.service))
  const podsByNs = group(data.pods, (p) => p.metadata.namespace)
  const podIndex = index(data.pods.map(podRef))
  const serviceUIDs = new Map(
    data.services.map((s) => [keyOf(id(s)), s.metadata.uid]),
  )
  const slices = group(
    data[sliceKind].filter((slice) => {
      const m = slice.metadata
      const name = m.labels?.['kubernetes.io/service-name']
      if (!name) return false
      const uid = serviceUIDs.get(key(m.namespace, name))
      const owner = m.ownerReferences?.find((o) => o.kind === 'Service')
      if (owner && (owner.name !== name || (owner.uid && owner.uid !== uid))) {
        warnings.push(
          'EndpointSlice ' +
            keyOf(id(slice)) +
            ' · Service owner is missing or replaced',
        )
        return false
      }
      return true
    }),
    (s) =>
      key(
        s.metadata.namespace,
        s.metadata.labels?.['kubernetes.io/service-name'],
      ),
  )
  const rules = data[policies].map((p) => {
    const spec = p.spec || {}
    const types = spec.policyTypes || [
      'Ingress',
      ...(spec.egress?.length ? ['Egress'] : []),
    ]
    return {
      ...id(p),
      selector: spec.podSelector,
      types,
      ingress: spec.ingress || [],
      egress: spec.egress || [],
      pods: (podsByNs.get(p.metadata.namespace) || [])
        .filter((o) => selected(spec.podSelector, o.metadata.labels))
        .map((o) => o.metadata.name),
    }
  })
  const services = data.services.map((s) => {
    const { namespace, name } = s.metadata,
      serviceKey = key(namespace, name)
    const spec = s.spec || {}
    const selector = spec.selector
    const pods = new Map()
    if (selector && Object.keys(selector).length)
      for (const pod of podsByNs.get(namespace) || []) {
        if (selected({ matchLabels: selector }, pod.metadata.labels))
          pods.set(pod.metadata.name, podRef(pod))
      }
    const endpoints = (slices.get(serviceKey) || []).map((slice) => ({
      ...id(slice),
      ports: slice.ports || [],
      family: slice.addressType,
      endpoints: (slice.endpoints || []).map((e) => {
        const t = e.targetRef
        const target =
          t?.kind === 'Pod' &&
          (!t.namespace || t.namespace === namespace) &&
          (!t.apiVersion || t.apiVersion === 'v1')
            ? podIndex.get(key(t.namespace || namespace, t.name))
            : null
        const pod = target && (!t.uid || t.uid === target.uid) ? target : null
        if (pod && pod.namespace === namespace) pods.set(pod.name, pod)
        return {
          addresses: e.addresses || [],
          node: e.nodeName,
          zone: e.zone,
          conditions: e.conditions || {},
          pod,
          target: t?.name,
          targetNamespace: t?.namespace,
          targetKind: t?.kind,
        }
      }),
    }))
    return {
      ...id(s),
      type: spec.type || 'ClusterIP',
      address: spec.externalName || spec.clusterIP,
      externalIPs: [
        ...(spec.externalIPs || []),
        ...(s.status?.loadBalancer?.ingress || []).map(
          (x) => x.ip || x.hostname,
        ),
      ],
      ports: spec.ports || [],
      selector,
      paths: byService.get(serviceKey) || [],
      slices: endpoints,
      pods: [...pods.values()],
      policies: rules
        .filter(
          (p) =>
            p.namespace === namespace && p.pods.some((name) => pods.has(name)),
        )
        .map((p) => p.name),
    }
  })
  const serviceMap = index(services)
  return {
    services,
    policies: rules,
    gateways,
    unresolved: paths.filter(
      (p) => !serviceMap.has(key(p.namespaceRef, p.service)),
    ),
    gatewayAPI: known.has(gates),
    warnings,
  }
}

function className(o) {
  return (
    o.spec?.storageClassName ??
    o.metadata.annotations?.['volume.beta.kubernetes.io/storage-class']
  )
}
async function storage(a) {
  const primary = [claims, 'persistentvolumes', classes, 'pods']
  const { data, warnings, known } = await collect(
    a,
    [...primary, snapshots, snapClasses],
    primary,
  )
  const consumers = new Map()
  const claimIndex = new Map(data[claims].map((c) => [keyOf(id(c)), c]))
  const missing = []
  for (const p of data.pods)
    for (const v of p.spec?.volumes || []) {
      const name =
        v.persistentVolumeClaim?.claimName ||
        (v.ephemeral?.volumeClaimTemplate && p.metadata.name + '-' + v.name)
      if (!name) continue
      const k = key(p.metadata.namespace, name)
      const claim = claimIndex.get(k)
      // Generic ephemeral claims are valid only for their owning Pod.
      const ephemeral = v.ephemeral?.volumeClaimTemplate
      if (
        !claim ||
        (ephemeral &&
          !claim.metadata.ownerReferences?.some(
            (o) => o.kind === 'Pod' && o.controller && o.uid === p.metadata.uid,
          ))
      ) {
        missing.push({
          ...podRef(p),
          claim: name,
          volume: v.name,
          reason: claim ? 'Different owner' : 'Missing or unreadable',
        })
        continue
      }
      if (!consumers.has(k)) consumers.set(k, [])
      consumers.get(k).push({
        ...podRef(p),
        volume: v.name,
        readOnly: v.persistentVolumeClaim?.readOnly === true,
      })
    }
  const volumes = data.persistentvolumes.map((p) => ({
    ...id(p),
    storageClass: className(p),
    capacity: p.spec?.capacity?.storage,
    phase: p.status?.phase,
    driver: p.spec?.csi?.driver,
    reclaim: p.spec?.persistentVolumeReclaimPolicy,
    claim: p.spec?.claimRef?.name,
    claimNamespace: p.spec?.claimRef?.namespace,
    claimUID: p.spec?.claimRef?.uid,
  }))
  return {
    missing,
    claims: data[claims].map((p) => ({
      ...id(p),
      objectVersion: p.metadata.resourceVersion,
      phase: p.status?.phase,
      capacity: p.status?.capacity?.storage,
      requested: p.spec?.resources?.requests?.storage,
      storageClass: className(p),
      volume: p.spec?.volumeName,
      volumeMode: p.spec?.volumeMode || 'Filesystem',
      accessModes: p.spec?.accessModes || [],
      conditions: conditions(p.status?.conditions),
      pods: consumers.get(keyOf(id(p))) || [],
    })),
    volumes,
    classes: data[classes].map((c) => ({
      ...id(c),
      driver: c.provisioner,
      expansion: c.allowVolumeExpansion === true,
      binding: c.volumeBindingMode || 'Immediate',
      reclaim: c.reclaimPolicy || 'Delete',
      default:
        c.metadata.annotations?.[
          'storageclass.kubernetes.io/is-default-class'
        ] === 'true',
    })),
    snapshots: data[snapshots].map((s) => ({
      ...id(s),
      objectVersion: s.metadata.resourceVersion,
      content:
        s.status?.boundVolumeSnapshotContentName ||
        s.spec?.source?.volumeSnapshotContentName,
      claim: s.spec?.source?.persistentVolumeClaimName,
      snapshotClass: s.spec?.volumeSnapshotClassName,
      ready: s.status?.readyToUse,
      error: s.status?.error?.message,
      size: s.status?.restoreSize,
      created: s.status?.creationTime || s.metadata.creationTimestamp,
    })),
    snapshotClasses: data[snapClasses].map((c) => ({
      ...id(c),
      driver: c.driver,
      deletionPolicy: c.deletionPolicy,
    })),
    snapshotAPI: known.has(snapshots),
    warnings,
  }
}

// Compare quantities as exact integer fractions, including decimal and IEC suffixes.
function bytes(s) {
  const m =
    typeof s === 'string' &&
    s.match(/^\+?(\d+\.?\d*|\.\d+)([KMGTPE]i|[numkMGTPE]|[eE][+-]?\d{1,3})?$/)
  if (!m || s.length > 80) throw Error('Enter a storage quantity such as 20Gi.')
  const [whole, fraction = ''] = m[1].split('.')
  const unit = m[2] || ''
  const binary = unit.endsWith('i')
  const exponent = binary
    ? 0
    : unit.length > 1
      ? Number(unit.slice(1))
      : 'num kMGTPE'.indexOf(unit || ' ') * 3 - 9
  const shift = exponent - fraction.length
  const n =
    BigInt(whole + fraction) *
    (binary ? 1024n ** BigInt(' KMGTPE'.indexOf(unit[0])) : 1n)
  if (!n) throw Error('Storage capacity must be positive.')
  return [
    n * 10n ** BigInt(Math.max(shift, 0)),
    10n ** BigInt(Math.max(-shift, 0)),
  ]
}
function compare(a, b) {
  const [x, y] = bytes(a),
    [u, v] = bytes(b)
  return x * v - y * u
}
function name(s) {
  if (
    typeof s !== 'string' ||
    !s ||
    s.length > 253 ||
    !s
      .split('.')
      .every((label) => /^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$/.test(label))
  )
    throw Error('Enter a valid Kubernetes resource name.')
  return s
}
const claimType = { apiVersion: 'v1', namespaced: true, resource: claims }
const snapshotType = {
  apiVersion: snapshotGroup + '/v1',
  namespaced: true,
  resource: snapshots,
}
async function change(a) {
  const restore = a.op === 'topology.restore'
  const ns = name(a.namespace)
  const path = pathFor(restore ? snapshotType : claimType, ns, name(a.name))
  const target = await api(a, path)
  if (a.uid && target.metadata.uid !== a.uid)
    throw Error(
      'The selected object has been replaced. Refresh before retrying.',
    )
  if (
    a.objectVersion != null &&
    a.objectVersion !== target.metadata.resourceVersion
  )
    throw Error(
      'The selected object has changed. Refresh and review the latest version.',
    )
  if (target.metadata.deletionTimestamp)
    throw Error('This object is terminating.')
  const create = async (type, kind, n, spec) => {
    const created = await api(a, pathFor(type, ns), {
      method: 'POST',
      body: {
        apiVersion: type.apiVersion,
        kind,
        metadata: { name: name(n), namespace: ns },
        spec,
      },
    })
    return kind + ' ' + created.metadata.name + ' created'
  }
  if (restore) {
    if (!target.status?.readyToUse)
      throw Error('The snapshot is not ready to restore.')
    bytes(a.capacity)
    if (
      target.status.restoreSize &&
      compare(a.capacity, target.status.restoreSize) < 0n
    )
      throw Error('Use at least the snapshot restore size.')
    const mode = a.volumeMode || 'Filesystem',
      access = a.accessMode || 'ReadWriteOnce'
    if (
      !['Filesystem', 'Block'].includes(mode) ||
      ![
        'ReadWriteOnce',
        'ReadWriteMany',
        'ReadWriteOncePod',
        'ReadOnlyMany',
      ].includes(access)
    )
      throw Error('Choose valid volume and access modes.')
    return create(claimType, 'PersistentVolumeClaim', a.claimName, {
      accessModes: [access],
      volumeMode: mode,
      ...(a.storageClass && { storageClassName: name(a.storageClass) }),
      resources: { requests: { storage: a.capacity } },
      dataSource: {
        apiGroup: snapshotGroup,
        kind: 'VolumeSnapshot',
        name: a.name,
      },
    })
  }
  if (target.status?.phase !== 'Bound') throw Error('Select a bound claim.')
  if (a.op === 'topology.expand') {
    const current = target.spec.resources.requests.storage
    if (
      compare(a.capacity, current) <= 0n ||
      (target.status?.capacity?.storage &&
        compare(a.capacity, target.status.capacity.storage) <= 0n)
    )
      throw Error(
        'Choose a capacity larger than the current request and allocation.',
      )
    const updated = await api(a, path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/merge-patch+json' },
      body: {
        metadata: { resourceVersion: target.metadata.resourceVersion },
        spec: { resources: { requests: { storage: a.capacity } } },
      },
    })
    return (
      'Requested ' + updated.spec.resources.requests.storage + ' for ' + a.name
    )
  }
  return create(snapshotType, 'VolumeSnapshot', a.snapshotName, {
    source: { persistentVolumeClaimName: a.name },
    ...(a.snapshotClass && { volumeSnapshotClassName: name(a.snapshotClass) }),
  })
}
export async function topology(a) {
  switch (a.op) {
    case 'topology.network':
      return network(a)
    case 'topology.storage':
      return storage(a)
    case 'topology.expand':
    case 'topology.snapshot':
    case 'topology.restore':
      return change(a)
    default:
      throw Error('Unknown topology operation.')
  }
}
