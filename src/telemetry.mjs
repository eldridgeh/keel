import { api } from './client.mjs'

// All network access stays on the selected Kubernetes connection. An endpoint
// is a verified Service and TCP port, never a URL or path from a caller.
const providers = {
  nodeExporter: ['Node Exporter', /(?:^|-)node-?exporter(?:-|$)/, [9100]],
  kubeStateMetrics: [
    'kube-state-metrics',
    /(?:^|-)kube-state-metrics(?:-|$)/,
    [8080],
  ],
  victoriaMetrics: [
    'VictoriaMetrics',
    /(?:^|-)(?:victoria-?metrics|vm-?single|vmselect)(?:-|$)/,
    [8428, 8481],
  ],
  prometheus: ['Prometheus', /(?:^|-)prometheus(?:-|$)/, [9090]],
  victoriaLogs: [
    'VictoriaLogs',
    /(?:^|-)(?:victoria-?logs|vl-?single|vlselect)(?:-|$)/,
    [9428, 9471],
  ],
  victoriaTraces: [
    'VictoriaTraces',
    /(?:^|-)(?:victoria-?traces|vt-?single|vtselect)(?:-|$)/,
    [10428, 10471],
  ],
  alertmanager: [
    'Alertmanager',
    /(?:^|-)(?:alertmanager|vmalertmanager)(?:-|$)/,
    [9093],
  ],
}
const nsPath = (a) => (a.namespace ? '/namespaces/' + a.namespace : '')
const core = (a) => '/api/v1' + nsPath(a)
const param = (params) => '?' + new URLSearchParams(params)
const iso = (ms) => new Date(ms).toISOString()
const timeout = (ms = 12000) => AbortSignal.timeout(ms)
const denied = (error) => [401, 403].includes(error.statusCode)
const message = (e) =>
  e.name === 'AbortError'
    ? 'Request timed out.'
    : String(e.message).slice(0, 360)
function validName(value, label) {
  if (
    typeof value !== 'string' ||
    value.length > 253 ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(value)
  )
    throw Error('Invalid ' + label + '.')
  return value
}
function required(value, label, max = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.length > max)
    throw Error('Provide ' + label + ' (up to ' + max + ' characters).')
  return value.trim()
}
function count(n, max) {
  if (!Number.isSafeInteger(n) || n < 1 || n > max)
    throw Error('Expected an integer between 1 and ' + max + '.')
  return n
}
async function optional(warnings, label, task, fallback) {
  try {
    return await task()
  } catch (e) {
    warnings.push(label + ' · ' + message(e))
    return fallback
  }
}

async function list(a, path, firstPage = false, params = {}) {
  const signal = timeout()
  const query = new URLSearchParams({
    limit: firstPage ? '1' : '500',
    ...params,
  })
  const items = []
  for (;;) {
    const page = await api(a, path + '?' + query, { signal })
    if (!Array.isArray(page?.items)) throw Error('Expected a Kubernetes list.')
    items.push(...page.items)
    if (firstPage || !page.metadata?.continue) return items
    query.set('continue', page.metadata.continue)
  }
}

async function services(a) {
  const warnings = []
  let items, error, metricsService
  const override = {
    'telemetry.logs': 'victoriaLogs',
    'telemetry.traces': 'victoriaTraces',
    'telemetry.range': a.source,
    'telemetry.investigate': a.source,
    'telemetry.samples': a.source,
  }[a.op]
  if (a.endpoint) {
    const match = /^([a-z0-9-]+)\/([a-z0-9-]+):(\d+)$/.exec(a.endpoint)
    if (!match) throw Error('Expected a namespace/service:port endpoint.')
    const [, namespace, name, port] = match
    count(+port, 65535)
    const path = core({ namespace }) + '/services'
    try {
      items = [await api(a, path + '/' + name, { signal: timeout() })]
    } catch (e) {
      if (!denied(e)) throw e
      items = await list(a, path, false, {
        fieldSelector: 'metadata.name=' + name,
      })
    }
    items = items.filter(
      (s) => s.metadata?.namespace === namespace && s.metadata.name === name,
    )
  } else {
    try {
      items = await list(a, '/api/v1/services')
    } catch (e) {
      const namespace = a.namespace
      if (!denied(e) || !namespace) throw e
      error = e
      items = await list(a, core({ namespace }) + '/services')
      warnings.push(
        'Cluster-wide Service access denied. Discovery is limited to ' +
          namespace +
          '.',
      )
    }
  }
  const targets = []
  for (const { metadata: m, spec } of items) {
    if (!spec?.ports || spec.type === 'ExternalName') continue
    const names = [
      m.name,
      m.labels?.['app.kubernetes.io/name'],
      m.labels?.['app.kubernetes.io/component'],
      m.labels?.['app.kubernetes.io/instance'],
      m.labels?.app,
      spec.selector?.['app.kubernetes.io/name'],
      spec.selector?.app,
    ]
      .filter(Boolean)
      .map((name) => name.toLowerCase())
    if (names.some((name) => /(?:^|-)metrics-server(?:-|$)/.test(name)))
      metricsService = m.namespace + '/' + m.name
    const ports = spec.ports.filter(
      (p) =>
        (!p.protocol || p.protocol === 'TCP') &&
        (!a.endpoint ||
          a.endpoint === m.namespace + '/' + m.name + ':' + p.port),
    )
    const candidates = []
    for (const [id, [, pattern, defaults]] of Object.entries(providers)) {
      if (!names.some((s) => pattern.test(s))) continue
      const port = ports.find(
        (p) =>
          defaults.includes(p.port) || defaults.includes(Number(p.targetPort)),
      )
      if (port) candidates.push({ id, port, priority: 2 })
      // Charts commonly expose their HTTP port as 80 with a named targetPort.
      else if (
        !names.some((s) =>
          /(?:operator|pushgateway|agent|ingest|storage|insert|adapter|blackbox|webhook|grafana)/.test(
            s,
          ),
        )
      ) {
        const web = ports.find(
          (p) =>
            [80, 443].includes(p.port) ||
            /^(?:https?|web|metrics)(?:-|$)/.test(p.name) ||
            /^(?:https?|web)(?:-|$)/.test(p.targetPort) ||
            ['http', 'https'].includes(p.appProtocol),
        )
        if (web)
          candidates.push({
            id,
            port: web,
            priority: id === 'prometheus' ? 0 : 1,
          })
      }
    }
    // Read-only overrides support custom chart names and port mappings while
    // retaining Kubernetes authorization and the provider's fixed API routes.
    const match =
      a.endpoint && override && ports.length
        ? { id: override, port: ports[0] }
        : candidates.sort((x, y) => y.priority - x.priority)[0]
    if (!match) continue
    const { id, port } = match
    const name = validName(m.name, 'Service name')
    const namespace = validName(m.namespace, 'Service namespace')
    const number = count(port.port, 65535)
    const secure =
      number === 443 ||
      /^https(?:-|$)/.test(port.name) ||
      port.appProtocol === 'https'
    const endpoint = namespace + '/' + name + ':' + number
    // Kubernetes authorizes the entire Service proxy path segment, including
    // the TLS prefix and port. Preserve it for named permission checks.
    const proxyName = (secure ? 'https:' : '') + name + ':' + number
    const path =
      '/api/v1/namespaces/' + namespace + '/services/' + proxyName + '/proxy'
    const prefix =
      id === 'victoriaMetrics' &&
      (number === 8481 ||
        Number(port.targetPort) === 8481 ||
        names.some((s) => s.includes('vmselect')))
        ? '/select/0/prometheus'
        : ''
    targets.push({
      id,
      endpoint,
      proxyName,
      path: path + prefix,
      headless: spec.clusterIP === 'None',
    })
  }
  targets.sort(
    (a, b) =>
      Number(a.headless) - Number(b.headless) ||
      a.endpoint.localeCompare(b.endpoint),
  )
  return { targets, warnings, error, metricsService }
}

function choose(catalog, id, endpoint, write = false) {
  const matches = catalog.targets.filter((t) => t.id === id)
  if (!matches.length) {
    if (catalog.error) throw catalog.error
    throw Error(
      (providers[id]?.[0] || 'Monitoring source') + ' Service not found.',
    )
  }
  if (endpoint) {
    const target = matches.find((t) => t.endpoint === endpoint)
    if (!target)
      throw Error('Selected endpoint is unavailable. Refresh discovery.')
    return target
  }
  if (matches.length > 1) {
    if (write)
      throw Error(
        'Multiple Alertmanager Services found. Choose an endpoint from discovery.',
      )
    catalog.warnings.push(
      'Multiple ' +
        providers[id][0] +
        ' Services found. Using ' +
        matches[0].endpoint +
        '.',
    )
  }
  return matches[0]
}

// Read bounded bodies, including chunked responses with no Content-Length.
export async function read(
  a,
  path,
  { text = false, probe = false, exposition = false, ...options } = {},
) {
  const stream = await api(a, path, {
    ...options,
    stream: true,
    signal: timeout(probe ? 6000 : 15000),
  })
  stream.setEncoding('utf8')
  let data = ''
  for await (const chunk of stream) {
    data += chunk
    if (data.length > 12 * 1024 * 1024)
      throw Error('Monitoring response too large. Narrow the query.')
    if (
      probe &&
      text &&
      data.includes('\n') &&
      (!exposition || sampleLine.test(data))
    )
      break
  }
  if (text) return data
  try {
    return data.trim() ? JSON.parse(data) : null
  } catch {
    throw Error('Invalid monitoring JSON. Check the selected service and port.')
  }
}

const jaeger = '/select/jaeger/api'
const logPath = '/select/logsql/query'
const am = '/api/v2'
const nodePath = (node) =>
  '/api/v1/nodes/' + validName(node, 'node') + '/proxy/metrics'
const sampleLine = /^[a-zA-Z_:][\w:]*(?:\{.*\})?\s+[-+\d.]/m
function isExposition(body) {
  if (!/^(?:# (?:HELP|TYPE) |[a-zA-Z_:][\w:]*[{ ])/m.test(body))
    throw Error('Expected Prometheus metrics.')
}
async function probe(a, { id, path }) {
  const opts = { probe: true }
  if (id === 'victoriaTraces') {
    const services = (await read(a, path + jaeger + '/services', opts))?.data
    if (!Array.isArray(services))
      throw Error('Invalid Jaeger services response.')
    return services.length > 0
  } else if (id === 'victoriaLogs') {
    const data = await read(
      a,
      path +
        logPath +
        param({ query: '* | fields _time', start: '1h', limit: 1 }),
      {
        ...opts,
        text: true,
      },
    )
    if (data.trim()) JSON.parse(data.trim().split('\n')[0])
    return !!data.trim()
  } else if (id === 'alertmanager') {
    if (!Array.isArray(await read(a, path + am + '/alerts', opts)))
      throw Error('Invalid alerts response.')
  } else if (id === 'prometheus' || id === 'victoriaMetrics') {
    const query =
      'count by (__name__) ({__name__=~"up|container_cpu_usage_seconds_total|container_memory_working_set_bytes|kube_pod_info|node_cpu_seconds_total"})'
    const result = await read(
      a,
      path + '/api/v1/query' + param({ query, timeout: '5s' }),
      opts,
    )
    if (result?.status !== 'success' || !Array.isArray(result.data?.result))
      throw Error(result?.error || 'Metrics query unavailable.')
    return result.data.result.some((r) => Number(r.value?.[1]) > 0)
  } else {
    const body = await read(a, path, { ...opts, text: true, exposition: true })
    isExposition(body)
    return sampleLine.test(body)
  }
}

async function metrics(a, firstPage = false, pod = '') {
  for (const version of ['v1beta1', 'v1']) {
    const path = '/apis/metrics.k8s.io/' + version + nsPath(a) + '/pods'
    try {
      return {
        path,
        items: pod
          ? [await api(a, path + '/' + pod, { signal: timeout() })]
          : await list(a, path, firstPage),
      }
    } catch (e) {
      if (e.statusCode !== 404 || version === 'v1') throw e
    }
  }
}
const nodes = async (a) =>
  (await list(a, '/api/v1/nodes')).map((n) => n.metadata.name).sort()
async function discover(a) {
  const catalog = await services(a).catch((error) => ({
    targets: [],
    warnings: [message(error)],
    error,
  }))
  const { targets, warnings } = catalog
  let nodeNames = []
  const sources = await Promise.all(
    [
      ['metricsServer', 'Metrics Server'],
      ['kubelet', 'Kubelet / cAdvisor'],
      ...Object.entries(providers).map(([id, [name]]) => [id, name]),
    ].map(async ([id, name]) => {
      const matches = targets.filter((t) => t.id === id)
      const row = {
        id,
        name,
        endpoint: matches[0]?.endpoint || '',
        endpoints: matches.map((t) => t.endpoint),
        proxyNames: Object.fromEntries(
          matches.map((t) => [t.endpoint, t.proxyName]),
        ),
        status: 'ready',
        detail: '',
      }
      try {
        if (id === 'metricsServer') {
          const result = await metrics(a, true)
          row.endpoint = result.path
          row.hasSamples = result.items.some((p) =>
            p.containers?.some((c) => c.usage?.cpu || c.usage?.memory),
          )
          if (!row.hasSamples)
            row.detail = 'API reachable. No pod samples returned.'
        } else if (id === 'kubelet') {
          nodeNames = await nodes(a)
          if (!nodeNames.length) throw Error('No nodes available.')
          row.endpoint = nodeNames[0]
          row.hasSamples = await probe(a, {
            id,
            path: nodePath(row.endpoint) + '/cadvisor',
          })
          row.detail = 'Checked cAdvisor on ' + row.endpoint + '.'
        } else if (!matches.length) {
          if (catalog.error) throw catalog.error
          row.status = 'missing'
          row.detail = 'No matching Service discovered.'
        } else {
          const checked = await Promise.allSettled(
            matches.slice(0, 3).map((target) =>
              probe(a, {
                id,
                path:
                  target.path +
                  (['nodeExporter', 'kubeStateMetrics'].includes(id)
                    ? '/metrics'
                    : ''),
              }),
            ),
          )
          const reachable = (r) => r.status === 'fulfilled'
          let best = checked.findIndex((r) => reachable(r) && r.value !== false)
          if (best < 0) best = checked.findIndex(reachable)
          if (best < 0) throw checked[0].reason
          row.endpoint = matches[best].endpoint
          row.hasSamples = checked[best].value
          if (matches.length > 1)
            row.detail =
              'Checked ' +
              checked.length +
              ' of ' +
              matches.length +
              ' Services.'
        }
        if (row.hasSamples === false) {
          row.status = 'empty'
          row.detail ||=
            'API reachable. ' +
            (id === 'victoriaLogs'
              ? 'No logs in the last hour.'
              : id === 'victoriaTraces'
                ? 'No trace services returned.'
                : 'No current scrape or Kubernetes samples returned.')
        }
      } catch (e) {
        row.status = denied(e) ? 'denied' : 'error'
        row.detail = message(e)
        if (id === 'metricsServer' && e.statusCode === 404) {
          if (catalog.metricsService)
            row.detail =
              catalog.metricsService +
              ' discovered, but the resource metrics API is unavailable.'
          else if (!catalog.error) row.status = 'missing'
          else if (denied(catalog.error)) row.status = 'denied'
        }
      }
      row.reachable = ['ready', 'empty'].includes(row.status)
      return row
    }),
  )
  return { sources, warnings, nodes: nodeNames }
}

async function samples(a) {
  const { source, limit, query = '' } = a
  if (
    !['kubelet', 'cadvisor', 'nodeExporter', 'kubeStateMetrics'].includes(
      source,
    )
  )
    throw Error('Choose a live metrics source.')
  let endpoint,
    path,
    warnings = []
  if (source === 'kubelet' || source === 'cadvisor') {
    endpoint = a.node || (await nodes(a))[0]
    path = nodePath(endpoint) + (source === 'cadvisor' ? '/cadvisor' : '')
  } else {
    const catalog = await services(a)
    const target = choose(catalog, source, a.endpoint)
    endpoint = target.endpoint
    warnings = catalog.warnings
    if (source === 'nodeExporter')
      warnings.push(
        'One exporter backend per request. The Service may select a different node on refresh.',
      )
    path = target.path + '/metrics'
  }
  // kube-state-metrics can expose millions of lines. Stop receiving once
  // the requested page is complete instead of buffering the entire scrape.
  const stream = await api(a, path, { stream: true, signal: timeout(15000) })
  stream.setEncoding('utf8')
  const lines = []
  const filter = query.toLowerCase()
  let tail = '',
    seen = false,
    bytes = 0
  function sample(line) {
    if (!line) return
    if (!seen) {
      isExposition(line)
      seen = true
    }
    if (line[0] !== '#' && line.toLowerCase().includes(filter)) lines.push(line)
  }
  for await (const chunk of stream) {
    bytes += Buffer.byteLength(chunk)
    if (bytes > 64 * 1024 * 1024) {
      warnings.push('Searched the first 64 MiB of samples.')
      tail = ''
      break
    }
    const rows = (tail + chunk).split(/\r?\n/)
    tail = rows.pop()
    if (tail.length > 1024 * 1024) throw Error('Invalid metrics line length.')
    for (const line of rows) {
      sample(line)
      if (lines.length === limit) {
        warnings.push('Reached the limit of ' + limit + ' matching samples.')
        return { endpoint, lines, warnings }
      }
    }
  }
  sample(tail)
  if (!seen) throw Error('No metrics returned.')
  return { endpoint, lines, warnings }
}

const stores = ['victoriaMetrics', 'prometheus']

async function withMetrics(a, catalog, fetch) {
  const { warnings, targets } = catalog
  const selected = targets.find((t) => t.endpoint === a.endpoint)
  const source = a.source || selected?.id
  if (source && !stores.includes(source))
    throw Error('Choose Prometheus or VictoriaMetrics.')
  if (a.endpoint) return fetch(choose(catalog, source, a.endpoint))
  const candidates = (source ? [source] : stores).flatMap((id) =>
    targets.filter((t) => t.id === id).slice(0, 3),
  )
  if (!candidates.length)
    throw catalog.error || Error('No historical metrics Service available.')
  let empty, failure
  for (const [index, target] of candidates.entries()) {
    try {
      const report = await fetch(target)
      if (
        report.series.some((s) => s.points.some(([, v]) => Number.isFinite(v)))
      )
        return report
      empty ??= report
    } catch (e) {
      failure = e
    }
    const next = candidates[index + 1]
    if (next)
      warnings.push(
        target.endpoint +
          ' returned no usable history. Trying ' +
          providers[next.id][0] +
          ' at ' +
          next.endpoint +
          '.',
      )
  }
  if (empty) return empty
  throw failure
}
async function range(a, target, query, warnings) {
  const { start, end } = a
  const step = Math.max(15, Math.ceil((end - start) / 240))
  const response = await read(
    a,
    target.path +
      '/api/v1/query_range' +
      param({ query, start, end, step, limit: 101, timeout: '12s' }),
  )
  const data = response?.data
  if (
    response?.status !== 'success' ||
    data?.resultType !== 'matrix' ||
    !Array.isArray(data.result)
  )
    throw Error(
      response?.error || 'Expected a range vector from the metrics server.',
    )
  if (response.warnings?.length) warnings.push(...response.warnings)
  if (response.isPartial)
    warnings.push('The metrics server returned a partial result.')
  if (data.result.length > 100)
    warnings.push('Showing the first 100 series. Narrow the query.')
  if (data.result.some((r) => r.histograms?.length))
    warnings.push('Histogram samples require a scalar aggregation to plot.')
  const series = data.result
    .slice(0, 100)
    .filter((row) => row.values?.length)
    .map((row) => ({
      labels: row.metric,
      points: row.values.map(([time, value]) => [
        time * 1000,
        value != null && value !== '' && Number.isFinite(Number(value))
          ? Number(value)
          : null,
      ]),
    }))
  return { source: target.id, endpoint: target.endpoint, series, warnings }
}

async function logs(a, target, query, warnings) {
  const { start, end, limit } = a
  const raw = await read(
    a,
    target.path + logPath + param({ query, start, end, limit, timeout: '12s' }),
    { text: true },
  )
  const entries = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let fields
    try {
      fields = JSON.parse(line)
    } catch {
      throw Error('Invalid LogsQL response. Expected JSON lines.')
    }
    entries.push({
      time: fields._time || '',
      message: fields._msg ?? fields.message ?? '',
      fields,
    })
    if (entries.length === limit) {
      warnings.push('Reached the limit of ' + limit + ' log entries.')
      break
    }
  }
  return { endpoint: target.endpoint, entries, warnings }
}

async function traces(a, target, warnings) {
  const base = target.path + jaeger
  const fetchData = async (path) => {
    const result = await read(a, base + path)
    if (!Array.isArray(result?.data))
      throw Error(result?.errors?.[0]?.msg || 'Invalid Jaeger response.')
    if (result.errors?.length)
      warnings.push(...result.errors.map((e) => String(e.msg || e)))
    return result.data
  }
  let path
  if (a.traceId) {
    if (!/^(?:[a-f0-9]{16}|[a-f0-9]{32})$/i.test(a.traceId))
      throw Error('Provide a 16- or 32-digit hexadecimal trace ID.')
    path = '/traces/' + a.traceId
  } else if (a.service) {
    path =
      '/traces' +
      param({
        service: required(a.service, 'a service'),
        start: a.start * 1e6,
        end: a.end * 1e6,
        limit: a.limit,
      })
  }
  const [services, traces] = await Promise.all([
    path
      ? optional(warnings, 'Services', () => fetchData('/services'), [])
      : fetchData('/services'),
    path ? fetchData(path) : [],
  ])
  return { endpoint: target.endpoint, services, traces, warnings }
}

async function alerts(a, target, warnings) {
  const get = async (kind) => {
    const filter =
      a.namespace && kind === 'alerts'
        ? param({ filter: 'namespace=' + JSON.stringify(a.namespace) })
        : ''
    const values = await read(a, target.path + am + '/' + kind + filter)
    if (!Array.isArray(values))
      throw Error('Invalid Alertmanager ' + kind + ' response.')
    return values
  }
  const [alerts, silences] = await Promise.all(
    ['alerts', 'silences'].map((k) =>
      optional(warnings, k, () => get(k), null),
    ),
  )
  if (!alerts && !silences) throw Error(warnings.join(' · '))
  const ns = a.namespace
  return {
    endpoint: target.endpoint,
    alerts: (alerts || []).filter((row) => !ns || row.labels?.namespace === ns),
    silences: (silences || []).filter(
      (row) =>
        !ns ||
        row.matchers?.some(
          (m) =>
            m.name === 'namespace' &&
            m.value === ns &&
            !m.isRegex &&
            m.isEqual !== false,
        ),
    ),
    warnings,
  }
}

function silenceBody(a) {
  let labels
  try {
    labels = JSON.parse(a.labels)
  } catch {}
  if (
    !labels ||
    Array.isArray(labels) ||
    typeof labels !== 'object' ||
    !Object.keys(labels).length
  )
    throw Error('Provide exact alert labels as a JSON object.')
  const matchers = Object.entries(labels).map(([name, value]) => {
    if (
      !/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name) ||
      typeof value !== 'string' ||
      !value.trim()
    )
      throw Error('Provide nonempty exact alert label values.')
    return { name, value, isRegex: false, isEqual: true }
  })
  if (a.namespace && labels.namespace !== a.namespace)
    throw Error('Include the selected namespace in the silence matchers.')
  const now = Date.now()
  return {
    matchers,
    startsAt: iso(now),
    endsAt: iso(now + count(a.minutes, 1440) * 60000),
    comment: required(a.comment, 'a reason', 1024),
    createdBy: required(a.createdBy, 'an author', 128),
  }
}

// Investigation follows retained owner UIDs. Label similarity and name prefixes
// are not enough to attribute another workload's activity to this one.
const workloads = {
  pods: '/api/v1',
  deployments: '/apis/apps/v1',
  replicasets: '/apis/apps/v1',
  statefulsets: '/apis/apps/v1',
  daemonsets: '/apis/apps/v1',
  jobs: '/apis/batch/v1',
  cronjobs: '/apis/batch/v1',
}
const revision = (rs) =>
  rs.metadata.annotations?.['deployment.kubernetes.io/revision']
const owns = (ids, item) =>
  item.metadata.ownerReferences?.some(
    (r) => r.controller !== false && ids.has(r.uid),
  )
function quantity(raw) {
  const match = String(raw).match(
    /^([+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?)([numkKMGTPE]i?)?$/,
  )
  if (!match) return NaN
  const suffix = match[2] || ''
  const factor = {
    n: 1e-9,
    u: 1e-6,
    m: 1e-3,
    '': 1,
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
  return Number(match[1]) * factor[suffix]
}
function podSummary(pod, metric, add) {
  const name = pod.metadata.name
  const states = [
    ...(pod.status?.containerStatuses || []),
    ...(pod.status?.initContainerStatuses || []),
  ]
  for (const c of states) {
    const exit = c.lastState?.terminated
    if (exit?.finishedAt && c.restartCount > 0)
      add(
        exit.finishedAt,
        'restart',
        c.name + ' · ' + (exit.reason || 'Previous container exited'),
        'Exit ' + exit.exitCode + ' · ' + c.restartCount + ' restarts total',
        name,
      )
  }
  const total = (key) => {
    if (!metric?.containers?.length) return null
    const sum = metric.containers.reduce(
      (n, c) => n + quantity(c.usage?.[key]),
      0,
    )
    return Number.isFinite(sum) ? sum : null
  }
  return {
    name,
    uid: pod.metadata.uid,
    restarts: states.length
      ? states.reduce((sum, c) => sum + c.restartCount, 0)
      : null,
    cpu: total('cpu'),
    memory: total('memory'),
    timestamp: metric?.timestamp || null,
  }
}

function recordRevisions(sets, add) {
  let previous
  for (const rs of sets.sort(
    (x, y) =>
      Date.parse(x.metadata.creationTimestamp) -
      Date.parse(y.metadata.creationTimestamp),
  )) {
    const spec = rs.spec?.template?.spec
    const time = rs.metadata.creationTimestamp
    const images = spec?.containers?.map((c) => c.image).join(', ')
    const title = revision(rs)
      ? 'ReplicaSet · revision ' + revision(rs)
      : 'ReplicaSet created'
    add(
      time,
      'rollout',
      title,
      [rs.metadata.name, images].filter(Boolean).join(' · '),
    )
    if (previous && spec) {
      const changed = []
      for (const key of [
        'volumes',
        'serviceAccountName',
        'nodeSelector',
        'affinity',
        'tolerations',
      ]) {
        if (JSON.stringify(previous[key]) !== JSON.stringify(spec[key]))
          changed.push(key)
      }
      for (const c of spec.containers || []) {
        const before = previous.containers?.find((p) => p.name === c.name)
        if (!before) {
          changed.push(c.name + ' added')
          continue
        }
        for (const key of [
          'resources',
          'env',
          'envFrom',
          'volumeMounts',
          'command',
          'args',
          'readinessProbe',
          'livenessProbe',
        ]) {
          if (JSON.stringify(before[key]) !== JSON.stringify(c[key]))
            changed.push(c.name + ' ' + key)
        }
      }
      if (changed.length)
        add(time, 'config', 'Pod template changed', changed.join(', '))
    }
    previous = spec
  }
}

// Only request metadata for referenced ConfigMaps. Never read Secret objects
// or include literal environment values in configuration evidence.
async function configs(a, spec, add, warnings) {
  const names = new Set()
  for (const volume of spec?.volumes || []) {
    if (volume.configMap?.name) names.add(volume.configMap.name)
    for (const s of volume.projected?.sources || [])
      if (s.configMap?.name) names.add(s.configMap.name)
  }
  for (const c of [
    ...(spec?.containers || []),
    ...(spec?.initContainers || []),
  ]) {
    for (const row of c.envFrom || [])
      if (row.configMapRef?.name) names.add(row.configMapRef.name)
    for (const row of c.env || [])
      if (row.valueFrom?.configMapKeyRef?.name)
        names.add(row.valueFrom.configMapKeyRef.name)
  }
  if (names.size > 8)
    warnings.push('Checked only the first eight referenced ConfigMaps.')
  await Promise.all(
    [...names].slice(0, 8).map((name) =>
      optional(warnings, 'ConfigMap ' + name, async () => {
        const { metadata: m } = await api(
          a,
          core(a) + '/configmaps/' + validName(name, 'ConfigMap name'),
          {
            headers: {
              Accept:
                'application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1',
            },
            signal: timeout(),
          },
        )
        add(m.creationTimestamp, 'config', 'ConfigMap created', name)
        for (const f of m.managedFields || []) {
          if (
            f.time !== m.creationTimestamp &&
            (f.fieldsV1?.['f:data'] || f.fieldsV1?.['f:binaryData'])
          )
            add(
              f.time,
              'config',
              'ConfigMap · last managed data update',
              name + ' · ' + f.manager,
            )
        }
      }),
    ),
  )
}

// Keep series separate until the identity and lifetime of *each* pod are
// checked. A reused StatefulSet name can otherwise leak the previous pod's
// counters into a new pod, even at timestamps after the replacement.
const uidLabels = [
  'uid',
  'pod_uid',
  'k8s_pod_uid',
  'kubernetes_pod_uid',
  'keel_cgroup_uid',
]
// Existing cAdvisor scrapes may expose a UID only in the raw cgroup path.
// Extract it before summing containers without retaining unbounded id labels.
const cgroup =
  '.*[-/]pod([a-f0-9]{8})[-_]([a-f0-9]{4})[-_]([a-f0-9]{4})[-_]([a-f0-9]{4})[-_]([a-f0-9]{12})([./].*|$)'
function podSamples(series, pods, namespace, window, warnings) {
  const matching = new Map()
  let skipped = false
  for (const { labels, points } of series) {
    const pod = pods.find((p) => p.metadata.name === labels?.pod)?.metadata
    const uids = uidLabels.map((k) => labels?.[k]).filter(Boolean)
    if (
      !pod ||
      (labels.namespace && labels.namespace !== namespace) ||
      uids.some((uid) => uid !== pod.uid)
    ) {
      skipped = true
      continue
    }
    const exact = uids.length > 0
    const previous = matching.get(pod.name)
    if (previous?.exact && !exact) continue
    const created = Date.parse(pod.creationTimestamp)
    if ((!Number.isFinite(created) || !labels.namespace) && !exact) {
      skipped = true
      continue
    }
    const values = previous?.exact === exact ? previous.values : new Map()
    for (const [time, value] of points) {
      if (time - window < created || !Number.isFinite(time)) {
        skipped = true
        continue
      }
      if (value != null) values.set(time, (values.get(time) || 0) + value)
      else if (!values.has(time)) values.set(time, null)
    }
    matching.set(pod.name, { exact, values })
  }
  const warn =
    'Excluded history outside retained pod identities or lifetimes. Rates require a complete five-minute window and memory a one-minute window.'
  if (skipped && !warnings.includes(warn)) warnings.push(warn)
  const fallback =
    'Some series have no pod UID. Matched by namespace and pod name only within the current pod lifetime.'
  if (
    [...matching.values()].some((m) => !m.exact) &&
    !warnings.includes(fallback)
  )
    warnings.push(fallback)
  return matching
}

// CFS percentages are weighted by observed periods, pairing only the same
// pods and timestamps in numerator and denominator.
function totals(samples, periods) {
  const sums = new Map()
  for (const [name, { values, exact }] of samples || []) {
    const other = periods?.get(name)
    for (const [time, value] of values) {
      const row = sums.get(time) || { total: null, count: 0 }
      const n = other?.values.get(time)
      if (value != null && (!periods || (n > 0 && exact === other.exact))) {
        row.total = (row.total || 0) + value
        if (periods) row.count += n
      }
      sums.set(time, row)
    }
  }
  return [...sums]
    .sort(([a], [b]) => a - b)
    .map(([time, { total, count }]) => [
      time,
      periods && count ? (100 * total) / count : total,
    ])
}

async function historical(a, catalog, pods, add, warnings) {
  if (!catalog?.targets.some((t) => stores.includes(t.id))) {
    warnings.push(
      'No historical metrics Service available. CPU throttling history requires cAdvisor counters in Prometheus or VictoriaMetrics.',
    )
    return {}
  }
  const names = pods
    .map((p) => p.metadata.name.replaceAll('.', '\\.'))
    .join('|')
  const selector =
    '{namespace="' +
    a.namespace +
    '",pod=~' +
    JSON.stringify(names) +
    ',container!="",container!="POD"}'
  const group = 'sum by (namespace,pod,' + uidLabels.join(',') + ')'
  const queries = [
    ['CPU usage', 'container_cpu_usage_seconds_total'],
    ['Memory working set', 'container_memory_working_set_bytes'],
    ['Throttled periods', 'container_cpu_cfs_throttled_periods_total'],
    ['CFS periods', 'container_cpu_cfs_periods_total'],
  ]
  const report = await withMetrics(a, catalog, async (target) => {
    const [cpu, memory, throttled, periods] = await Promise.all(
      queries.map(([name, metric], index) =>
        optional(warnings, target.endpoint + ' · ' + name, async () => {
          // Use an explicit gauge window too. Bare instant selectors may
          // carry an old value forward for the backend's lookback period.
          const gauge = index === 1
          const measure = gauge
            ? 'last_over_time(' + metric + selector + '[1m])'
            : 'rate(' + metric + selector + '[5m])'
          const query =
            group +
            '(label_replace(' +
            measure +
            ', "keel_cgroup_uid", "$1-$2-$3-$4-$5", "id", "' +
            cgroup +
            '"))'
          const result = await range(a, target, query, warnings)
          const samples = podSamples(
            result.series,
            pods,
            a.namespace,
            gauge ? 60000 : 300000,
            warnings,
          )
          if (
            ![...samples.values()].some(({ values }) =>
              [...values.values()].some(Number.isFinite),
            )
          )
            throw Error('No matching pod samples.')
          return samples
        }),
      ),
    )
    const series = [
      { name: 'CPU usage', unit: 'cores', points: totals(cpu) },
      { name: 'Memory working set', unit: 'bytes', points: totals(memory) },
      {
        name: 'CPU throttling',
        unit: '%',
        points: periods ? totals(throttled, periods) : [],
      },
    ].filter((s) => s.points.some(([, v]) => Number.isFinite(v)))
    return { source: target.id, endpoint: target.endpoint, series }
  })
  const percent = report.series.find((s) => s.unit === '%')
  const peak = percent?.points.reduce(
    (p, q) => (q[1] != null && (!p || q[1] > p[1]) ? q : p),
    null,
  )
  if (peak?.[1] > 0)
    add(
      iso(peak[0]),
      'throttle',
      'Peak CPU throttling',
      peak[1].toFixed(2) + '% of observed CFS periods over 5 minutes',
    )
  return report
}

async function workloadLogs(a, catalog, pods, add, warnings) {
  if (catalog?.targets.some((t) => t.id === 'victoriaLogs')) {
    const target = choose(catalog, 'victoriaLogs')
    const values = pods.map((p) => JSON.stringify(p.metadata.name)).join(',')
    const nsKeys = [
      'namespace',
      'k8s.namespace.name',
      'kubernetes.pod_namespace',
      'kubernetes.namespace',
      'kubernetes.namespace_name',
    ]
    const podKeys = [
      'pod',
      'k8s.pod.name',
      'kubernetes.pod_name',
      'kubernetes.pod',
    ]
    const filter = (keys, expr) =>
      '(' + keys.map((k) => k + ':' + expr).join(' OR ') + ')'
    const query =
      filter(nsKeys, '=' + JSON.stringify(a.namespace)) +
      ' AND ' +
      filter(podKeys, 'in(' + values + ')')
    const result = await optional(warnings, 'VictoriaLogs', () =>
      logs({ ...a, limit: 50 }, target, query, warnings),
    )
    if (result?.entries.length) {
      let matched = false
      for (const row of result.entries) {
        const name = podKeys.map((k) => row.fields[k]).find(Boolean)
        const pod = pods.find((p) => p.metadata.name === name)
        const namespaces = nsKeys.map((k) => row.fields[k]).filter(Boolean)
        const uids = [
          'k8s.pod.uid',
          'kubernetes.pod_uid',
          'kubernetes.pod_id',
          'pod_uid',
        ]
          .map((k) => row.fields[k])
          .filter(Boolean)
        const created = Date.parse(pod?.metadata.creationTimestamp)
        if (
          !pod ||
          namespaces.some((n) => n !== a.namespace) ||
          uids.some((uid) => uid !== pod.metadata.uid) ||
          (!uids.length && (!namespaces.length || !Number.isFinite(created))) ||
          !Number.isFinite(Date.parse(row.time)) ||
          Date.parse(row.time) < created
        )
          continue
        add(row.time, 'log', 'VictoriaLogs', row.message, name)
        matched = true
      }
      if (matched) return
    }
  }
  const containers = pods.flatMap((p) =>
    (p.spec?.containers || []).map((c) => ({
      pod: p.metadata.name,
      created: Date.parse(p.metadata.creationTimestamp),
      container: c.name,
      restarted: p.status?.containerStatuses?.some(
        (s) => s.name === c.name && s.restartCount > 0,
      ),
    })),
  )
  containers.sort((a, b) => Number(!!b.restarted) - Number(!!a.restarted))
  if (!containers.length) return
  warnings.push(
    'No matching archived logs. Showing recent Kubernetes logs for up to four containers.',
  )
  const streams = containers
    .slice(0, 4)
    .flatMap((c) => (c.restarted ? [c, { ...c, previous: true }] : [c]))
  await Promise.all(
    streams.map(({ pod, container, created, previous = false }) =>
      optional(warnings, 'Logs ' + pod, async () => {
        const path =
          core(a) +
          '/pods/' +
          validName(pod, 'pod') +
          '/log' +
          param({
            container,
            previous,
            timestamps: true,
            sinceSeconds: a.minutes * 60,
            tailLines: 10,
            limitBytes: 16384,
          })
        const raw = await api(a, path, { text: true, signal: timeout() })
        for (const line of raw.trim().split('\n')) {
          const space = line.indexOf(' ')
          if (space > 0 && Date.parse(line.slice(0, space)) >= created)
            add(
              line.slice(0, space),
              'log',
              container + (previous ? ' · previous' : ''),
              line.slice(space + 1),
              pod,
            )
        }
      }),
    ),
  )
}

async function investigate(a) {
  validName(a.namespace, 'namespace')
  validName(a.name, 'workload name')
  const input = required(a.kind, 'a workload kind').toLowerCase().split('.')[0]
  const kind = input.endsWith('s') ? input : input + 's'
  if (!Object.hasOwn(workloads, kind))
    throw Error(
      'Select a Pod, Deployment, ReplicaSet, DaemonSet, StatefulSet, Job or CronJob.',
    )
  const path = (k) => workloads[k] + nsPath(a) + '/' + k
  const object = await api(a, path(kind) + '/' + a.name, { signal: timeout() })
  const meta = object?.metadata
  if (
    !meta?.uid ||
    meta.name !== a.name ||
    meta.namespace !== a.namespace ||
    (a.uid && meta.uid !== a.uid)
  )
    throw Error('Workload identity changed. Refresh the selection.')
  const timeline = [],
    warnings = []
  function add(time, type, title, detail, pod) {
    const ms = Date.parse(time)
    if (ms >= a.start * 1000 && ms <= a.end * 1000 + 999)
      timeline.push({
        time: iso(ms),
        type,
        title,
        detail: String(detail || '').slice(0, 2048),
        pod,
      })
  }
  add(
    meta.creationTimestamp,
    'event',
    'Workload created',
    kind + '/' + meta.name,
  )
  for (const f of meta.managedFields || []) {
    if (
      f.fieldsV1?.['f:spec'] &&
      !f.subresource &&
      f.time !== meta.creationTimestamp
    )
      add(f.time, 'config', 'Last managed spec update', f.manager)
  }
  const spec =
    object.spec?.template?.spec ||
    object.spec?.jobTemplate?.spec?.template?.spec ||
    (kind === 'pods' && object.spec)
  const readList = (label, path, params) =>
    optional(warnings, label, () => list(a, path, false, params), [])
  const nested =
    kind === 'deployments' ? 'replicasets' : kind === 'cronjobs' ? 'jobs' : null
  const [children, allPods, events, usage, catalog, logCatalog] =
    await Promise.all([
      nested ? readList(nested, path(nested)) : [],
      kind === 'pods' ? [object] : readList('Pods', path('pods')),
      readList(
        'Events',
        core(a) + '/events',
        kind === 'pods'
          ? { fieldSelector: 'involvedObject.uid=' + meta.uid }
          : {},
      ),
      optional(warnings, 'Metrics Server', () =>
        metrics(a, false, kind === 'pods' ? a.name : ''),
      ),
      optional(warnings, 'Monitoring discovery', () => services(a)),
      a.endpoint
        ? optional(warnings, 'Log discovery', () =>
            services({ ...a, endpoint: '' }),
          )
        : null,
      configs(a, spec, add, warnings),
    ])
  const ids = new Set([meta.uid])
  const retained = children.filter((c) => c.metadata.uid && owns(ids, c))
  if (nested === 'replicasets') recordRevisions(retained, add)
  for (const child of retained) ids.add(child.metadata.uid)
  const pods = allPods.filter(
    (p) => p.metadata.uid && (p.metadata.uid === meta.uid || owns(ids, p)),
  )
  const byName = new Map(usage?.items?.map((m) => [m.metadata.name, m]))
  const summaries = pods.map((p) => {
    ids.add(p.metadata.uid)
    const metric = byName.get(p.metadata.name)
    const stale =
      (metric?.metadata.uid && metric.metadata.uid !== p.metadata.uid) ||
      (metric?.metadata.namespace &&
        metric.metadata.namespace !== a.namespace) ||
      !(
        Date.parse(metric?.timestamp) >=
        Date.parse(p.metadata.creationTimestamp)
      )
    return podSummary(p, stale ? null : metric, add)
  })
  if (usage && summaries.some((p) => p.cpu === null || p.memory === null))
    warnings.push('Some pods have no current CPU or memory sample.')
  for (const event of events) {
    const ref = event.involvedObject || event.regarding
    if (!ids.has(ref?.uid)) continue
    add(
      event.series?.lastObservedTime ||
        event.lastTimestamp ||
        event.eventTime ||
        event.metadata.creationTimestamp,
      event.type === 'Warning' ? 'warning' : 'event',
      event.reason || event.type,
      event.message || event.note,
      ref.kind === 'Pod' ? ref.name : undefined,
    )
  }
  let history = {}
  if (pods.length) {
    if (pods.length > 25)
      warnings.push('Historical queries cover the first 25 retained pods.')
    const selected = pods.slice(0, 25)
    ;[history] = await Promise.all([
      optional(
        warnings,
        'Metrics history',
        () => historical(a, catalog, selected, add, warnings),
        {},
      ),
      workloadLogs(a, logCatalog || catalog, selected, add, warnings),
    ])
  } else
    warnings.push(
      'No retained pods identified. Pod metrics and logs are unavailable.',
    )
  if (catalog) warnings.push(...catalog.warnings)
  if (logCatalog) warnings.push(...logCatalog.warnings)
  timeline.sort((x, y) => Date.parse(y.time) - Date.parse(x.time))
  if (timeline.length > 500)
    warnings.push('Showing the latest 500 timeline entries.')
  return {
    timeline: timeline.slice(0, 500),
    pods: summaries,
    series: [],
    source: '',
    ...history,
    warnings,
  }
}

const text = { type: 'string' }
export const fields = {
  source: {
    ...text,
    description:
      'Source ID returned by discovery. Use cadvisor for kubelet cAdvisor metrics.',
  },
  node: {
    ...text,
    description: 'Exact Kubernetes node name for kubelet samples.',
  },
  endpoint: {
    ...text,
    description:
      'Exact Kubernetes namespace/service:port. For custom metrics Services include source. Alertmanager writes require discovered Services.',
  },
  query: {
    ...text,
    description:
      'PromQL, LogsQL or a literal sample filter, according to the tool.',
  },
  minutes: {
    type: 'integer',
    minimum: 1,
    maximum: 10080,
    description:
      'Time window in minutes. Silences are limited to 1440 minutes.',
  },
  limit: { type: 'integer', minimum: 1, maximum: 500 },
  service: text,
  traceId: text,
  labels: {
    ...text,
    description:
      'JSON-encoded object of exact alert label/value pairs. Include namespace when selected.',
  },
  comment: text,
  createdBy: text,
  silenceId: text,
}
const optionalTarget = ['namespace', 'endpoint']
export const tools = [
  [
    'telemetry.discover',
    'Check monitoring APIs, Service endpoints and node names. Distinguishes missing from denied access.',
    ['context'],
    ['namespace'],
  ],
  [
    'telemetry.samples',
    'Read live nodeExporter, kubeStateMetrics, kubelet or cadvisor samples. Filter by literal text.',
    ['context', 'source'],
    [...optionalTarget, 'node', 'query', 'limit'],
  ],
  [
    'telemetry.range',
    'Query Prometheus or VictoriaMetrics history with PromQL. Scope the query with labels. Namespace only limits discovery fallback.',
    ['context', 'query'],
    [...optionalTarget, 'source', 'minutes'],
  ],
  [
    'telemetry.logs',
    'Search VictoriaLogs with LogsQL. Scope the query with fields. Namespace only limits discovery fallback.',
    ['context', 'query'],
    [...optionalTarget, 'minutes', 'limit'],
  ],
  [
    'telemetry.traces',
    'List VictoriaTraces services or query traces by service or hexadecimal trace ID.',
    ['context'],
    [...optionalTarget, 'service', 'traceId', 'minutes', 'limit'],
  ],
  [
    'telemetry.alerts',
    'Read Alertmanager alerts and silences. Optional namespace selects exact namespace labels.',
    ['context'],
    optionalTarget,
  ],
  [
    'telemetry.silence',
    'Create a bounded Alertmanager silence with exact label matchers.',
    ['context', 'labels', 'minutes', 'comment', 'createdBy'],
    optionalTarget,
    true,
  ],
  [
    'telemetry.expire',
    'Expire a specific Alertmanager silence by ID.',
    ['context', 'silenceId'],
    optionalTarget,
    true,
  ],
  [
    'telemetry.investigate',
    'Correlate workload events, retained revisions, configuration, restarts, logs, CPU, memory and throttling.',
    ['context', 'namespace', 'kind', 'name'],
    ['uid', 'minutes', 'source', 'endpoint'],
  ],
]
export async function telemetry(input) {
  required(input.context, 'a Kubernetes context')
  if (input.namespace) validName(input.namespace, 'namespace')
  const end = Math.floor(Date.now() / 1000)
  const minutes = count(input.minutes ?? 60, 10080)
  const a = {
    ...input,
    minutes,
    end,
    start: end - minutes * 60,
    limit: count(input.limit ?? 100, 500),
  }
  switch (a.op) {
    case 'telemetry.discover':
      return discover(a)
    case 'telemetry.samples':
      return samples(a)
    case 'telemetry.investigate':
      return investigate(a)
    case 'telemetry.silence': {
      const body = silenceBody(input)
      const target = choose(await services(a), 'alertmanager', a.endpoint, true)
      const result = await read(a, target.path + am + '/silences', {
        method: 'POST',
        body,
      })
      if (!result?.silenceID)
        throw Error(
          'No silence ID returned. Check Alertmanager before retrying.',
        )
      return { silenceID: result.silenceID }
    }
    case 'telemetry.expire': {
      const id = required(a.silenceId, 'a silence ID', 128)
      if (!/^[a-zA-Z0-9-]+$/.test(id)) throw Error('Invalid silence ID.')
      const target = choose(await services(a), 'alertmanager', a.endpoint, true)
      const path = target.path + am + '/silence/' + id
      if (a.namespace) {
        const row = await read(a, path)
        if (
          !row?.matchers?.some(
            (m) =>
              m.name === 'namespace' &&
              m.value === a.namespace &&
              !m.isRegex &&
              m.isEqual !== false,
          )
        )
          throw Error('The silence does not match the selected namespace.')
      }
      await read(a, path, { method: 'DELETE', text: true })
      return { silenceId: id }
    }
    case 'telemetry.range':
    case 'telemetry.logs':
    case 'telemetry.traces':
    case 'telemetry.alerts': {
      const catalog = await services(a)
      const { warnings } = catalog
      const target = (id) => choose(catalog, id, a.endpoint)
      if (a.op === 'telemetry.range')
        return withMetrics(a, catalog, (target) =>
          range(a, target, required(a.query, 'PromQL'), warnings),
        )
      if (a.op === 'telemetry.logs')
        return logs(
          a,
          target('victoriaLogs'),
          required(a.query, 'LogsQL'),
          warnings,
        )
      if (a.op === 'telemetry.traces')
        return traces(a, target('victoriaTraces'), warnings)
      return alerts(a, target('alertmanager'), warnings)
    }
    default:
      throw Error('Unknown telemetry operation.')
  }
}
