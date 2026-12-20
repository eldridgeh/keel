// Standalone browser fixture. The transport and path joins are exercised against
// an ephemeral Kubernetes API in topology.test.mjs.
export async function topologyFixture(a) {
  const ns = 'commerce',
    app = 'checkout-api'
  const ref = (name, namespace = ns) => ({
    name,
    namespace,
    uid: namespace + '-' + name,
  })
  const gateway = {
    ...ref('commerce-edge'),
    addresses: ['192.0.2.24'],
    listeners: [
      {
        name: 'https',
        port: 443,
        protocol: 'HTTPS',
        hostname: '*.example.org',
      },
    ],
    conditions: [{ type: 'Programmed', status: 'True' }],
  }
  const pods = ['86fc7-kd8zv', '5b94c-h7x2m', '5b94c-q9b4w'].map(
    (suffix, i) => ({
      ...ref(app + '-' + suffix),
      node: ['worker-03', 'worker-01', 'worker-02'][i],
      phase: 'Running',
      ready: i ? 'True' : 'False',
    }),
  )
  const policy = {
    ...ref('checkout-ingress'),
    selector: { matchLabels: { app } },
    types: ['Ingress'],
    ingress: [
      {
        from: [
          {
            namespaceSelector: {
              matchLabels: { 'kubernetes.io/metadata.name': 'edge' },
            },
          },
        ],
        ports: [{ protocol: 'TCP', port: 8080 }],
      },
    ],
    egress: [],
    pods: pods.map((p) => p.name),
  }
  if (a.op === 'topology.network')
    return {
      warnings: [],
      gatewayAPI: true,
      gateways: [gateway],
      policies: [policy],
      unresolved: [],
      services: [
        {
          ...ref(app),
          type: 'ClusterIP',
          address: '10.96.1.24',
          selector: { app },
          externalIPs: [],
          pods,
          policies: [policy.name],
          ports: [
            { name: 'http', port: 80, targetPort: 8080, protocol: 'TCP' },
          ],
          paths: [
            {
              ...ref('checkout'),
              resource: 'httproutes.gateway.networking.k8s.io',
              kind: 'HTTPRoute',
              hosts: ['checkout.example.org'],
              matches: [{ path: { type: 'PathPrefix', value: '/orders' } }],
              parents: [
                {
                  ...ref(gateway.name),
                  kind: 'Gateway',
                  gateway,
                  section: 'https',
                  conditions: [
                    { type: 'Accepted', status: 'True' },
                    { type: 'ResolvedRefs', status: 'True' },
                  ],
                },
              ],
              service: app,
              namespaceRef: ns,
              port: 80,
              weight: 1,
            },
            {
              ...ref('checkout-internal'),
              resource: 'ingresses.networking.k8s.io',
              kind: 'Ingress',
              hosts: ['internal.example.org'],
              matches: [{ path: { type: 'Prefix', value: '/checkout' } }],
              ingressClass: 'nginx',
              addresses: ['192.0.2.16'],
              service: app,
              namespaceRef: ns,
              port: 80,
            },
          ],
          slices: [
            {
              ...ref(app + '-c6kh7'),
              family: 'IPv4',
              ports: [{ name: 'http', protocol: 'TCP', port: 8080 }],
              endpoints: pods.map((pod, i) => ({
                pod,
                target: pod.name,
                targetKind: 'Pod',
                addresses: ['10.42.1.' + (31 + i)],
                node: pod.node,
                conditions: {
                  ready: i > 0,
                  serving: i > 0,
                  terminating: false,
                },
              })),
            },
          ],
        },
      ],
    }
  const storageClass = 'fast-ssd',
    volume = 'pvc-6f34f0a8-8c4c-44e8-81fe-c7aa339fb82f',
    claim = 'checkout-cache',
    driver = 'ebs.csi.aws.com'
  if (a.op === 'topology.storage')
    return {
      warnings: [],
      snapshotAPI: true,
      claims: [
        {
          ...ref(claim),
          volume,
          storageClass,
          phase: 'Bound',
          requested: '20Gi',
          capacity: '20Gi',
          volumeMode: 'Filesystem',
          accessModes: ['ReadWriteOnce'],
          conditions: [],
          pods: [{ ...pods[1], volume: 'cache', readOnly: false }],
        },
      ],
      volumes: [
        {
          ...ref(volume, ''),
          storageClass,
          capacity: '20Gi',
          phase: 'Bound',
          driver,
          reclaim: 'Retain',
          claim,
          claimNamespace: ns,
          claimUID: ref(claim).uid,
        },
      ],
      classes: [
        {
          ...ref(storageClass, ''),
          driver,
          expansion: true,
          binding: 'WaitForFirstConsumer',
          reclaim: 'Retain',
          default: true,
        },
      ],
      snapshots: [
        {
          ...ref('checkout-cache-daily'),
          claim,
          snapshotClass: 'daily',
          size: '20Gi',
          created: new Date(Date.now() - 14400000).toISOString(),
          ready: true,
        },
      ],
      snapshotClasses: [
        { ...ref('daily', ''), driver, deletionPolicy: 'Retain' },
      ],
    }
  if (a.op === 'topology.expand')
    return 'Requested ' + a.capacity + ' for ' + a.name
  if (a.op === 'topology.snapshot')
    return 'VolumeSnapshot ' + a.snapshotName + ' created'
  if (a.op === 'topology.restore')
    return 'PersistentVolumeClaim ' + a.claimName + ' created'
  throw Error('Unexpected topology request ' + a.op)
}
