// Serialized into the browser test. No runtime imports or cluster access.
export async function fleetFixture(a) {
  const G = 2 ** 30
  const sampledAt = new Date().toISOString()
  const version = 'v1.34.3'
  const nodes = [
    [4.1, 9.5, 5.95, 11.2, 24],
    [2.6, 6.2, 4.25, 8.5, 18],
    [5.5, 11.8, 6.5, 13.3, 28],
  ].map(([cpu, memory, requested, mem, pods], i) => ({
    name: 'worker-0' + (i + 1),
    uid: 'worker-' + i,
    version,
    measuredAt: sampledAt,
    ready: 'True',
    pressure: i === 2 ? ['DiskPressure'] : [],
    cordoned: false,
    capacity: { cpu: 8, memory: 16 * G, pods: 110 },
    allocatable: { cpu: 7.8, memory: 15 * G, pods: 110 },
    usage: { cpu, memory: memory * G },
    requested: { cpu: requested, memory: mem * G, pods },
  }))
  const pending = {
    name: 'build-agent-86fc7-wx2fg',
    namespace: 'delivery',
    uid: 'pending',
    state: 'Pending',
    reason: 'Pending',
  }
  const failure = {
    name: 'checkout-api-86fc7-kd8zv',
    namespace: 'commerce',
    uid: 'failing',
    state: 'Running',
    reason: 'CrashLoopBackOff',
    node: 'worker-03',
  }
  const healthy = {
    ...failure,
    name: 'checkout-api-5b94c-h7x2m',
    reason: 'Running',
    node: 'worker-01',
    uid: 'healthy',
  }
  if (a.op === 'fleet.summary') {
    const totals = {}
    for (const k of ['capacity', 'allocatable', 'usage', 'requested']) {
      const t = (totals[k] = {})
      for (const n of nodes)
        for (const [field, v] of Object.entries(n[k]))
          t[field] = (t[field] || 0) + v
    }
    return {
      nodes,
      version,
      totals,
      sampledAt,
      active: 71,
      pending: 1,
      problems: [failure, pending],
      warnings: [],
    }
  }
  if (a.op === 'fleet.node') {
    const n = nodes.find((x) => x.name === a.name) || nodes[0]
    const pods = Array.from({ length: n.requested.pods }, (_, i) =>
      i === 0
        ? n.pressure.length
          ? failure
          : { ...healthy, node: n.name }
        : {
            ...healthy,
            name:
              [
                'inventory',
                'payment-worker',
                'catalog-api',
                'storefront',
                'webhooks',
              ][i % 5] +
              '-86fc7-kd' +
              i,
            node: n.name,
            uid: 'pod-' + i,
          },
    )
    return {
      ...n,
      sampledAt,
      pods,
      labels: {
        'kubernetes.io/arch': 'amd64',
        'kubernetes.io/hostname': n.name,
        'kubernetes.io/os': 'linux',
        'topology.kubernetes.io/zone': 'us-east-1a',
      },
      taints: n.pressure.length
        ? [{ key: 'node.kubernetes.io/disk-pressure', effect: 'NoSchedule' }]
        : [],
      warnings: [],
      info: { architecture: 'amd64', osImage: 'Ubuntu 24.04 LTS' },
      conditions: [
        {
          type: 'Ready',
          message: 'Kubelet is posting ready status',
          status: 'True',
        },
        {
          type: 'MemoryPressure',
          message: 'Kubelet has sufficient memory',
          status: 'False',
        },
        {
          type: 'DiskPressure',
          message: n.pressure.length
            ? 'Kubelet has disk pressure'
            : 'Kubelet has no disk pressure',
          status: n.pressure.length ? 'True' : 'False',
        },
        {
          type: 'PIDPressure',
          message: 'Kubelet has sufficient PID available',
          status: 'False',
        },
      ],
    }
  }
  if (a.op === 'fleet.scheduling') {
    const isPending = a.name === pending.name
    const message =
      '0/3 nodes are available. 2 Insufficient cpu, 1 node had untolerated taint node.kubernetes.io/disk-pressure.'
    return {
      name: a.name,
      namespace: a.namespace,
      uid: a.uid,
      scheduler: 'default-scheduler',
      sampledAt,
      state: isPending ? 'Pending' : 'Running',
      reason: isPending ? 'Unschedulable' : 'Scheduled',
      assigned: isPending
        ? undefined
        : a.name === failure.name
          ? failure.node
          : healthy.node,
      evidence: isPending
        ? [{ time: sampledAt, message, reason: 'FailedScheduling' }]
        : [],
      warnings: [],
      constraints: { nodeSelector: { 'kubernetes.io/os': 'linux' } },
      gates: [],
      demand: {
        cpu: isPending ? 4 : 0.1,
        memory: isPending ? 2 * G : 128 * 2 ** 20,
        pods: 1,
      },
      scope:
        'Checks node selectors, required affinity, taints and requested resources. Storage binding, topology spread, reverse anti-affinity, preemption and scheduler plugins can change placement.',
      nodes: nodes.map((n) => ({
        ...n,
        available: {
          cpu: n.allocatable.cpu - n.requested.cpu,
          memory: n.allocatable.memory - n.requested.memory,
          pods: n.allocatable.pods - n.requested.pods,
        },
        blockers: n.pressure.length
          ? ['Untolerated node.kubernetes.io/disk-pressure:NoSchedule']
          : isPending
            ? ['Insufficient cpu']
            : [],
        notes: n.pressure,
      })),
    }
  }
  throw Error('The browser fixture has no node mutation endpoint.')
}
