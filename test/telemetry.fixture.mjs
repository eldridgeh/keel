// Browser fixture. Keep self-contained so Playwright can serialize it into the
// isolated panel. All data, including Alertmanager writes, stays in the test.
export async function telemetryFixture(a) {
  const now = Date.now()
  const time = (s) => new Date(now - s * 1000).toISOString()
  const warnings = []
  const nodes = ['worker-01', 'worker-02', 'worker-03']
  const ns = 'commerce',
    pod = 'checkout-api-86fc7-kd8zv'
  const sources = [
    [
      'metricsServer',
      'Metrics Server',
      '/apis/metrics.k8s.io/v1beta1/namespaces/commerce/pods',
    ],
    ['nodeExporter', 'Node Exporter', 'monitoring/node-exporter:9100'],
    [
      'kubeStateMetrics',
      'kube-state-metrics',
      'monitoring/kube-state-metrics:8080',
    ],
    ['kubelet', 'Kubelet / cAdvisor', nodes[0]],
    ['prometheus', 'Prometheus', 'monitoring/prometheus:9090'],
    ['victoriaMetrics', 'VictoriaMetrics', 'monitoring/vmsingle-atlas:8428'],
    ['victoriaLogs', 'VictoriaLogs', 'monitoring/victoria-logs:9428'],
    ['victoriaTraces', 'VictoriaTraces', 'monitoring/victoria-traces:10428'],
    ['alertmanager', 'Alertmanager', 'monitoring/alertmanager:9093'],
  ].map(([id, name, endpoint]) => ({
    id,
    name,
    endpoint,
    endpoints: [endpoint],
    status: 'ready',
    detail: '',
  }))
  const source = a.source || 'victoriaMetrics'
  const endpoint = (id) => sources.find((s) => s.id === id)?.endpoint || a.node
  const points = (fn) =>
    Array.from({ length: 121 }, (_, i) => {
      const age = ((120 - i) * (a.minutes || 60)) / 2
      return [now - age * 1000, fn(i, age)]
    })
  const cpu = points(
    (i, s) =>
      0.22 +
      0.028 * Math.sin(i * 0.58) +
      0.021 * Math.sin(i * 3.52) +
      (s < 480 ? 0.15 + 0.085 * Math.cos(i * 1.75) : 0),
  )
  const memory = points(
    (i, s) =>
      (418 +
        15 * Math.sin(i * 0.45) +
        0.25 * i +
        (s < 480 ? 95 + (140 * ((480 - s) % 90)) / 90 : 0)) *
      1048576,
  )
  const throttle = points((i, s) =>
    s > 480
      ? 1.4 + 0.45 * Math.cos(i * 0.84) + Math.sin(i * 1.21)
      : 5 + 17 * Math.pow(Math.sin(i * 1.15), 2),
  )
  const entries = [
    [18, 'Worker nearing memory limit', 'warn'],
    [26, 'Payment authorization timed out', 'error'],
    [37, 'Starting payment authorization', 'info'],
    [61, 'Checkout worker started', 'info'],
  ].map(([s, message, level]) => ({
    time: time(s),
    message,
    fields: { pod, namespace: ns, level, container: 'app' },
  }))
  const services = ['checkout-api', 'payments', 'inventory', 'order-events']
  const matchers = [
    { name: 'namespace', value: ns, isRegex: false, isEqual: true },
  ]
  const silences = (globalThis.__keelTestSilences ??= [
    {
      id: 'd9fb89a4-30a0-4939-ba37-599325ed8acc',
      comment: 'Inventory cache migration',
      createdBy: 'Atlas on-call',
      matchers: [
        ...matchers,
        { name: 'service', value: 'inventory', isRegex: false, isEqual: true },
      ],
      startsAt: time(90),
      endsAt: time(-1200),
      status: { state: 'active' },
    },
  ])
  switch (a.op) {
    case 'telemetry.discover':
      return { sources, nodes, warnings }
    case 'telemetry.investigate': {
      const series = [
        { name: 'CPU usage', unit: 'cores', points: cpu },
        { name: 'Memory working set', unit: 'bytes', points: memory },
        { name: 'CPU throttling', unit: '%', points: throttle },
      ]
      const peak = throttle.reduce((p, v) => (v[1] > p[1] ? v : p))
      const timeline = [
        {
          time: time(5),
          type: 'warning',
          title: 'BackOff',
          detail: 'Back-off restarting failed container app',
          pod,
        },
        {
          time: time(12),
          type: 'restart',
          title: 'app · OOMKilled',
          detail: 'Exit 137 · 6 restarts',
          pod,
        },
        ...entries.map((e) => ({
          time: e.time,
          type: 'log',
          title: 'VictoriaLogs',
          detail: e.message,
          pod,
        })),
        {
          time: time(65),
          type: 'event',
          title: 'Started',
          detail: 'Started container app',
          pod,
        },
        {
          time: new Date(peak[0]).toISOString(),
          type: 'throttle',
          title: 'Peak CPU throttling',
          detail:
            peak[1].toFixed(2) + '% of observed CFS periods over 5 minutes',
        },
        {
          time: time(479),
          type: 'event',
          title: 'ScalingReplicaSet',
          detail: 'Scaled down replica set checkout-api-5b94c to 2 from 3',
        },
        {
          time: time(480),
          type: 'config',
          title: 'Pod template changed',
          detail: 'app resources',
        },
        {
          time: time(480),
          type: 'rollout',
          title: 'Revision 42',
          detail: 'ghcr.io/atlas/checkout-api:v2.8.1',
        },
      ].sort((a, b) => Date.parse(b.time) - Date.parse(a.time))
      const pods = [
        pod,
        'checkout-api-5b94c-h7x2m',
        'checkout-api-5b94c-q9b4w',
      ].map((name, i) => ({
        name,
        restarts: i ? 0 : 6,
        cpu: [0.155, 0.115, 0.146][i],
        memory: [245, 253, 179][i] * 1048576,
      }))
      return {
        timeline,
        series,
        pods,
        warnings,
        source,
        endpoint: endpoint(source),
      }
    }
    case 'telemetry.range': {
      const series =
        a.query === 'up'
          ? nodes.map((instance, i) => ({
              labels: { instance, job: 'node-exporter' },
              points: points((j, s) => (i === 2 && s > 160 && s < 310 ? 0 : 1)),
            }))
          : [
              {
                labels: { namespace: ns, pod },
                points: a.query.includes('memory') ? memory : cpu,
              },
            ]
      return { source, endpoint: endpoint(source), series, warnings }
    }
    case 'telemetry.samples': {
      const lines = [
        'node_memory_MemAvailable_bytes 8407015424',
        'node_cpu_seconds_total{cpu="0",mode="idle"} 3915.5',
        'kube_pod_status_ready{namespace="commerce",condition="true",pod="' +
          pod +
          '"} 0',
        'container_memory_working_set_bytes{container="app",pod="' +
          pod +
          '"} 256901120',
        'kubelet_running_pods 64',
      ]
      const prefix = {
        nodeExporter: 'node_',
        kubeStateMetrics: 'kube_',
        kubelet: 'kubelet_',
        cadvisor: 'container_',
      }[source]
      return {
        endpoint: endpoint(source),
        warnings,
        lines: lines.filter(
          (s) =>
            s.startsWith(prefix) &&
            s.toLowerCase().includes((a.query || '').toLowerCase()),
        ),
      }
    }
    case 'telemetry.logs':
      return {
        entries: a.query?.includes('error')
          ? entries.filter((e) => e.fields.level === 'error')
          : entries,
        endpoint: endpoint('victoriaLogs'),
        warnings,
      }
    case 'telemetry.traces': {
      const traceID = a.traceId || 'c9a0272fb89d405880fd55a70ca5dbba'
      const spans = [
        ['POST /checkout', 0, 498, 0],
        ['GET /inventory', 14, 41, 2],
        ['POST /authorize', 79, 397, 1],
        ['publish checkout.failed', 480, 13, 3],
      ].map(([operationName, offset, ms, id], i) => ({
        traceID,
        spanID: 's' + i,
        operationName,
        startTime: (now - 26500 + offset) * 1000,
        duration: ms * 1000,
        processID: 'p' + id,
        tags: i === 2 ? [{ key: 'error', value: true }] : [],
      }))
      const processes = Object.fromEntries(
        services.map((serviceName, i) => ['p' + i, { serviceName }]),
      )
      return {
        services,
        traces: a.service || a.traceId ? [{ traceID, spans, processes }] : [],
        endpoint: endpoint('victoriaTraces'),
        warnings,
      }
    }
    case 'telemetry.alerts':
      return {
        silences,
        alerts: [
          {
            labels: {
              namespace: ns,
              alertname: 'KubePodCrashLooping',
              severity: 'critical',
              pod,
            },
            annotations: { summary: 'Container app has restarted six times.' },
            startsAt: time(270),
            status: { state: 'active' },
          },
        ],
        warnings,
        endpoint: endpoint('alertmanager'),
      }
    case 'telemetry.silence': {
      const silenceID = 'test-' + silences.length
      silences.push({
        id: silenceID,
        createdBy: a.createdBy,
        comment: a.comment,
        startsAt: time(0),
        endsAt: time(-a.minutes * 60),
        status: { state: 'active' },
        matchers: Object.entries(JSON.parse(a.labels)).map(([name, value]) => ({
          name,
          value,
          isRegex: false,
          isEqual: true,
        })),
      })
      return { silenceID }
    }
    case 'telemetry.expire': {
      const row = silences.find((s) => s.id === a.silenceId)
      row.status.state = 'expired'
      row.endsAt = time(0)
      return { silenceId: a.silenceId }
    }
    default:
      throw Error('Unsupported telemetry fixture operation ' + a.op)
  }
}
