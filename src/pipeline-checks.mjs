import { rules } from './collector.mjs'
import { servicePath } from './pipeline-charts.mjs'

const ready = (detail) => ({ status: 'ready', detail })
const pending = (detail) => ({ status: 'pending', detail })
const data = (detail) => ({ status: 'data', detail })
const error = (detail) => ({ status: 'error', detail })

// Verification should never disclose a log line, span payload, or alert body.
async function check(name, task) {
  try {
    return { name, ...(await task()) }
  } catch (e) {
    const code = e.statusCode
    const detail =
      code === 403
        ? 'Access denied. Check API and Service proxy permissions.'
        : code === 404
          ? 'Missing Service, workload or API path. Review the setup.'
          : code === 503
            ? 'No healthy backend yet. Check Pods, events and storage.'
            : 'Could not check the endpoint. Check access, response format and Pod readiness.'
    return { name, ...error((code ? 'HTTP ' + code + ' · ' : '') + detail) }
  }
}

async function rollout(a, request, name) {
  const agent = name === 'keel-otel'
  const path =
    '/apis/apps/v1/namespaces/' +
    a.namespace +
    (agent ? '/daemonsets/' : '/deployments/') +
    name
  const obj = await request(a, path)
  const status = obj.status || {}
  const desired = agent ? status.desiredNumberScheduled : obj.spec.replicas
  const updated = agent ? status.updatedNumberScheduled : status.updatedReplicas
  const count = agent ? status.numberReady : status.readyReplicas
  const detail =
    (count || 0) +
    '/' +
    (desired ?? '?') +
    ' ready · ' +
    (updated || 0) +
    ' updated'
  return desired > 0 &&
    updated === desired &&
    count === desired &&
    status.observedGeneration >= obj.metadata.generation
    ? ready(detail)
    : pending(detail + '. Check scheduling, images and storage.')
}

const series = [
  ['Node Exporter', 'node-exporter', 'node_cpu_seconds_total'],
  ['Kubernetes objects', 'kube-state-metrics', 'kube_pod_info'],
  ['Kubelet', 'kubelet', 'kubelet_node_name'],
  [
    'Container CPU',
    'cadvisor',
    'container_cpu_usage_seconds_total',
    ',pod!="",container!=""',
  ],
  [
    'Container memory',
    'cadvisor',
    'container_memory_working_set_bytes',
    ',pod!="",container!=""',
  ],
]

export async function verify(a, endpoints, { request, proxy }) {
  const { namespace } = a
  const query = async (expression) => {
    const path =
      servicePath(endpoints[endpoints.metricsStore]) +
      '/api/v1/query?' +
      new URLSearchParams({ query: expression, timeout: '10s' })
    const reply = await proxy(a, path)
    if (
      reply?.status !== 'success' ||
      !Array.isArray(reply.data?.result) ||
      reply.isPartial
    )
      throw Error('Invalid or partial metrics response.')
    return reply.data.result
  }
  const scope = 'keel_pipeline="' + namespace + '"'
  const evaluator = servicePath(namespace + '/keel-vmalert:8880')
  return Promise.all([
    ...['keel-vmagent', 'keel-otel', 'keel-vmalert'].map((name) =>
      check(name, () => rollout(a, request, name)),
    ),
    check('Metrics API', async () => {
      let result
      try {
        result = await request(a, '/apis/metrics.k8s.io/v1beta1/pods?limit=1')
      } catch (e) {
        if (e.statusCode !== 404) throw e
        result = await request(a, '/apis/metrics.k8s.io/v1/pods?limit=1')
      }
      return result?.items?.some((p) =>
        p.containers?.some((c) => c.usage?.cpu && c.usage?.memory),
      )
        ? data('Pod usage available.')
        : pending('No Pod usage returned.')
    }),
    check('Scrape targets', async () => {
      const rows = await query(
        'count by (job) (last_over_time(up{' + scope + '}[3m]) == 0)',
      )
      const down = rows.filter((r) => Number(r.value?.[1]) > 0)
      if (down.length)
        return error(
          'Failing targets · ' +
            down.map((r) => r.metric.job + ' (' + r.value[1] + ')').join(', '),
        )
      const up = await query(
        'count by (job) (last_over_time(up{' + scope + '}[3m]) == 1)',
      )
      const counts = new Map(up.map((r) => [r.metric.job, Number(r.value[1])]))
      const expected = [
        'node-exporter',
        'kube-state-metrics',
        'kubelet',
        'cadvisor',
        'keel-otel',
      ]
      const missing = expected.filter((job) => !counts.get(job))
      if (missing.length)
        return pending('No successful scrapes in 3 min · ' + missing.join(', '))
      const detail = expected
        .map((job) => job + ' ' + counts.get(job))
        .join(', ')
      return ['node-exporter', 'cadvisor', 'keel-otel'].some(
        (job) => counts.get(job) !== counts.get('kubelet'),
      )
        ? pending('Uneven node coverage · ' + detail)
        : data(detail)
    }),
    ...series.map(([name, job, metric, labels = '']) =>
      check(name, async () => {
        const selector =
          metric + '{' + scope + ',job="' + job + '"' + labels + '}'
        const rows = await query('count(count_over_time(' + selector + '[3m]))')
        const count = Number(rows[0]?.value?.[1])
        return count > 0
          ? data(count + ' series in 3 min · ' + metric)
          : pending('No ' + metric + ' samples in 3 min.')
      }),
    ),
    check('Pod logs', async () => {
      const path =
        servicePath(endpoints.victoriaLogs) +
        '/select/logsql/query?' +
        new URLSearchParams({
          query:
            'keel.pipeline:="' +
            namespace +
            '" AND keel.source:="pod-logs" | fields _time',
          start: '5m',
          limit: 1,
        })
      const body = await proxy(a, path, { text: true })
      if (!body.trim())
        return pending(
          'No new Pod logs in 5 min. Check the collector mount and file permissions.',
        )
      if (!JSON.parse(body.trim())._time) return error('Invalid log response.')
      return data('Collected Pod logs found in the last 5 min.')
    }),
    check('Application traces', async () => {
      // VictoriaTraces exposes LogsQL too. The Jaeger search route requires
      // a service name and can miss other instrumented applications.
      const path =
        servicePath(endpoints.victoriaTraces) +
        '/select/logsql/query?' +
        new URLSearchParams({
          query:
            '"resource_attr:keel.pipeline":="' +
            namespace +
            '" | fields _time,span_id',
          limit: 1,
          start: '15m',
        })
      const body = await proxy(a, path, { text: true })
      if (body.trim() && !JSON.parse(body.trim()).span_id)
        return error('Invalid trace response.')
      return body.trim()
        ? data('Collected spans in the last 15 min.')
        : pending(
            'No spans in 15 min. Send OTLP traces from an instrumented application.',
          )
    }),
    check('Alert rules', async () => {
      const result = await proxy(a, evaluator + '/api/v1/rules')
      const loaded = result?.data?.groups?.flatMap((g) => g.rules) || []
      if (result?.status !== 'success') return error('Rule API unavailable.')
      const matched = rules.map((name) => loaded.find((r) => r.name === name))
      if (matched.some((r) => r?.lastError || r?.health === 'err'))
        return error(
          'Rule evaluation failed. Check vmalert and metrics access.',
        )
      const healthy = matched.filter((r) => r?.health === 'ok').length
      const detail = healthy + '/' + rules.length + ' rules healthy.'
      return healthy === rules.length ? ready(detail) : pending(detail)
    }),
    check('Alertmanager', async () => {
      const alerts = await proxy(
        a,
        servicePath(endpoints.alertmanager) + '/api/v2/alerts',
      )
      if (!Array.isArray(alerts)) return error('Invalid Alertmanager response.')
      const count = alerts.filter(
        (row) => row.labels?.keel_pipeline === namespace,
      ).length
      return count
        ? data(
            count + ' alerts from this pipeline. Receiver delivery untested.',
          )
        : ready(
            'API reachable. No current pipeline alerts. Receiver delivery untested.',
          )
    }),
  ])
}
