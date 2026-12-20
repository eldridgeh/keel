import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { telemetry, tools } from '../src/telemetry.mjs'

const instant = (seconds) => new Date(Date.now() - seconds * 1000).toISOString()
const svc = (name, port, spec = {}) => ({
  metadata: { namespace: 'observe', name },
  spec: { ports: [{ port }], ...spec },
})
const match = {
  name: 'namespace',
  value: 'shop',
  isRegex: false,
  isEqual: true,
}
const silence = { id: 'a-2', matchers: [match] }
const scope = { context: 'east', namespace: 'shop' }
async function fixture(t, custom = () => undefined) {
  const dir = await mkdtemp(join(tmpdir(), 'keel-monitoring-'))
  const config = join(dir, 'config')
  const requests = []
  const services = [
    svc('prometheus-node-exporter', 9100),
    svc('kube-state-metrics', 8080),
    svc('prometheus-server', 80, { ports: [{ port: 80, targetPort: 9090 }] }),
    svc('victoria-metrics-single-server', 8428),
    svc('victoria-logs-single-server', 9428),
    svc('victoria-traces-single-vt-single-server', 10428),
    svc('alertmanager', 9093),
    svc('alertmanager-elsewhere', 9093, {
      type: 'ExternalName',
      externalName: 'example.org',
    }),
  ]
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const path = url.pathname
    const params = Object.fromEntries(url.searchParams)
    let raw = ''
    for await (const chunk of req) raw += chunk
    const row = {
      path,
      params,
      method: req.method,
      headers: req.headers,
      body: raw ? JSON.parse(raw) : null,
    }
    requests.push(row)
    const send = (data, code = 200) => {
      res.writeHead(code)
      res.end(typeof data === 'string' ? data : JSON.stringify(data))
    }
    const value = custom(row)
    if (value !== undefined) return send(value, value?.code || 200)
    if (path === '/api/v1/services') return send({ items: services })
    const single = services.find(
      (s) =>
        path ===
        '/api/v1/namespaces/' +
          s.metadata.namespace +
          '/services/' +
          s.metadata.name,
    )
    if (single) return send(single)
    if (path === '/api/v1/nodes')
      return send({ items: [{ metadata: { name: 'west-1' } }] })
    if (path.endsWith('/metrics') || path.endsWith('/metrics/cadvisor'))
      return send(
        '# HELP example test\nexample_total{job="a"} 1\nmemory_bytes 123\n',
      )
    if (path === '/apis/metrics.k8s.io/v1beta1/namespaces/shop/pods')
      return send({
        items: [
          {
            metadata: { name: 'web-pod' },
            timestamp: instant(10),
            containers: [
              { usage: { cpu: '125m', memory: '2Mi' } },
              { usage: { cpu: '900000n', memory: '512Ki' } },
            ],
          },
        ],
      })
    if (path.endsWith('/api/v1/query'))
      return send({
        status: 'success',
        data: {
          resultType: 'vector',
          result: [{ metric: { __name__: 'up' }, value: [1, '4'] }],
        },
      })
    if (path.endsWith('/api/v1/query_range'))
      return send({
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            {
              metric: { pod: 'web-pod', uid: 'pod-uid', namespace: 'shop' },
              values: [
                [params.end - 60, '13.4'],
                [params.end - 45, 'NaN'],
              ],
            },
          ],
        },
      })
    if (path.endsWith('/select/logsql/query'))
      return send(
        JSON.stringify({
          _time: instant(48),
          _msg: 'timeout',
          'k8s.pod.name': 'web-pod',
          'k8s.namespace.name': 'shop',
          'k8s.pod.uid': 'pod-uid',
        }) + '\n',
      )
    if (path.endsWith('/select/jaeger/api/services'))
      return send({ data: ['checkout'] })
    if (path.includes('/select/jaeger/api/traces'))
      return send({ data: [{ traceID: 'fedcba9876543210', spans: [] }] })
    if (path.endsWith('/api/v2/alerts'))
      return send([
        { labels: { namespace: 'other' } },
        { labels: { namespace: 'shop', alertname: 'Mem' } },
      ])
    if (path.endsWith('/api/v2/silences'))
      return send(
        req.method === 'POST'
          ? { silenceID: 'a-2' }
          : [silence, { id: 'other', matchers: [{ ...match, isRegex: true }] }],
      )
    if (path.endsWith('/api/v2/silence/a-2'))
      return send(req.method === 'DELETE' ? '' : silence)
    send({ message: 'Not found' }, 404)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  })
  await writeFile(
    config,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': 'unused',
      contexts: [{ name: 'east', context: { cluster: 'east', user: 'test' } }],
      users: [{ name: 'test', user: {} }],
      clusters: [
        {
          name: 'east',
          cluster: { server: 'http://127.0.0.1:' + server.address().port },
        },
      ],
    }),
  )
  return {
    requests,
    services,
    run: (op, options = {}) =>
      telemetry({ ...scope, config, op: 'telemetry.' + op, ...options }),
  }
}

test('discovers APIs and chart Services, reads live samples on the selected cluster', async (t) => {
  const { requests, run } = await fixture(t)
  const result = await run('discover')
  assert.equal(result.sources.length, 9)
  assert.deepEqual(
    result.sources.filter((s) => s.status !== 'ready'),
    [],
  )
  assert.deepEqual(result.nodes, ['west-1'])
  assert.deepEqual(
    result.sources.find((s) => s.id === 'alertmanager').endpoints,
    ['observe/alertmanager:9093'],
  )
  for (const source of [
    'nodeExporter',
    'kubeStateMetrics',
    'kubelet',
    'cadvisor',
  ]) {
    const row = await run('samples', { source, query: 'Memory' })
    assert.deepEqual(row.lines, ['memory_bytes 123'])
  }
  assert.ok(
    requests.some(
      (r) => r.path === '/api/v1/nodes/west-1/proxy/metrics/cadvisor',
    ),
  )
  assert.ok(
    requests.some(
      (r) =>
        r.path ===
        '/api/v1/namespaces/observe/services/kube-state-metrics:8080/proxy/metrics',
    ),
  )
  assert.ok(requests.every((r) => r.method === 'GET'))
})

test('distinguishes forbidden, broken and missing components, including namespace-only discovery', async (t) => {
  const { run } = await fixture(t, ({ path }) => {
    if (path === '/api/v1/services' || path === '/api/v1/nodes')
      return { code: 403, message: 'Forbidden' }
    if (path === '/api/v1/namespaces/shop/services')
      return {
        items: [
          {
            ...svc('prometheus', 9090),
            metadata: { name: 'prometheus', namespace: 'shop' },
          },
        ],
      }
    if (path.includes('/apis/metrics.k8s.io/')) return { code: 404 }
    if (path.endsWith('/query')) return { code: 503, message: 'No endpoints' }
  })
  const result = await run('discover')
  const status = (id) => result.sources.find((s) => s.id === id).status
  assert.equal(status('prometheus'), 'error')
  assert.equal(status('metricsServer'), 'denied')
  assert.equal(status('kubelet'), 'denied')
  assert.equal(status('victoriaLogs'), 'denied')
  assert.match(result.warnings.join(' '), /limited to shop/)
})

test('queries metrics, JSON-lines logs and Jaeger on fixed endpoints with correct units', async (t) => {
  const { run, requests, services } = await fixture(t)
  const query = 'sum(rate(cpu_total{pod="web&api"}[5m]))'
  const series = await run('range', { query, minutes: 15 })
  assert.equal(series.source, 'victoriaMetrics')
  let last = requests.at(-1)
  assert.equal(last.params.query, query)
  assert.equal(last.params.end - last.params.start, 900)
  assert.deepEqual(series.series[0].points, [
    [(last.params.end - 60) * 1000, 13.4],
    [(last.params.end - 45) * 1000, null],
  ])
  assert.equal(
    (await run('range', { query, source: 'prometheus' })).source,
    'prometheus',
  )
  services.push(svc('vmselect-demo', 8481))
  await run('range', { query, endpoint: 'observe/vmselect-demo:8481' })
  assert.match(
    requests.at(-1).path,
    /\/select\/0\/prometheus\/api\/v1\/query_range$/,
  )
  const logs = await run('logs', {
    query: 'namespace:="shop" | sort by (_time) desc',
    limit: 50,
  })
  assert.equal(logs.entries[0].message, 'timeout')
  assert.equal(logs.entries[0].fields['k8s.pod.name'], 'web-pod')
  assert.deepEqual((await run('traces')).services, ['checkout'])
  const traces = await run('traces', { service: 'checkout', minutes: 2 })
  last = requests.find((r) => r.params.service)
  assert.equal(last.params.end - last.params.start, 120e6)
  assert.equal(traces.traces[0].traceID, 'fedcba9876543210')
  await run('traces', { traceId: 'fedcba9876543210' })
  assert.ok(requests.find((r) => r.path.endsWith('/traces/fedcba9876543210')))
})

test('limits Alertmanager writes to the selected service and exact namespace matchers', async (t) => {
  const { run, requests, services } = await fixture(t)
  const report = await run('alerts')
  assert.equal(report.alerts.length, 1)
  assert.deepEqual(report.silences, [silence])
  assert.equal((await run('alerts', { namespace: '' })).alerts.length, 2)
  const labels = JSON.stringify({ namespace: 'shop', alertname: 'Mem' })
  const input = {
    labels,
    minutes: 15,
    createdBy: 'maintainer',
    comment: 'Deploying',
  }
  services.push(svc('ops-alertmanager', 9093))
  await assert.rejects(run('silence', input), /Multiple/)
  const endpoint = report.endpoint
  assert.equal((await run('silence', { ...input, endpoint })).silenceID, 'a-2')
  const { body, method, path } = requests.at(-1)
  assert.equal(method, 'POST')
  assert.equal(
    path,
    '/api/v1/namespaces/observe/services/alertmanager:9093/proxy/api/v2/silences',
  )
  assert.deepEqual(body.matchers[0], match)
  assert.equal(Date.parse(body.endsAt) - Date.parse(body.startsAt), 900000)
  await assert.rejects(
    run('expire', { silenceId: 'a-2', endpoint, namespace: 'other' }),
    /namespace/,
  )
  await run('expire', { silenceId: 'a-2', endpoint })
  assert.equal(requests.at(-1).method, 'DELETE')
  assert.equal(requests.filter((r) => r.method !== 'GET').length, 2)
  assert.deepEqual(
    tools.filter((t) => t[4]).map((t) => t[0]),
    ['telemetry.silence', 'telemetry.expire'],
  )
})

test('rejects spoofed proxy paths, invalid scopes and unbounded silence inputs', async (t) => {
  const { requests, run } = await fixture(t)
  for (const [op, args] of [
    ['range', { query: 'up', endpoint: 'https://outside.example.org' }],
    ['range', { query: 'up', minutes: 10081 }],
    ['traces', { traceId: '../../alerts' }],
    ['samples', { source: 'kubelet', node: '../../foo' }],
    ['discover', { namespace: '../kube-system' }],
    ['expire', { silenceId: '../silences' }],
    ['silence', { labels: '{}' }],
    ['silence', { labels: '{"namespace":"shop"}', minutes: 1441 }],
    ['silence', { labels: '{"namespace":"other"}', minutes: 1 }],
    ['investigate', { name: 'test', kind: 'secrets' }],
  ])
    await assert.rejects(run(op, args))
  assert.ok(
    requests.every((r) => r.method === 'GET' && r.path === '/api/v1/services'),
  )
})

function objects({ path }) {
  const metadata = (name, uid, owner, seconds = 60) => ({
    name,
    uid,
    namespace: 'shop',
    creationTimestamp: instant(seconds),
    ownerReferences: owner ? [{ uid: owner, controller: true }] : [],
  })
  const container = {
    name: 'web',
    image: 'api:v1',
    envFrom: [
      { configMapRef: { name: 'site-settings' } },
      { secretRef: { name: 'private' } },
    ],
  }
  const spec = { containers: [container] }
  const pod = {
    metadata: metadata('web-pod', 'pod-uid', 'rs-2', 450),
    spec,
    status: {
      containerStatuses: [
        {
          name: 'web',
          restartCount: 3,
          lastState: {
            terminated: {
              reason: 'OOMKilled',
              exitCode: 137,
              finishedAt: instant(50),
            },
          },
        },
      ],
    },
  }
  const set = (id) => ({
    metadata: {
      ...metadata('rs-' + id, 'rs-' + id, 'current', id === 1 ? 550 : 480),
      annotations: { 'deployment.kubernetes.io/revision': String(id) },
    },
    spec: {
      template: {
        spec: {
          containers: [
            { ...container, env: [{ name: 'TOKEN', value: 'SENSITIVE' + id }] },
          ],
        },
      },
    },
  })
  if (path.endsWith('/deployments/web'))
    return {
      metadata: metadata('web', 'current', null, 600),
      spec: { template: { spec } },
    }
  if (path.endsWith('/replicasets'))
    return {
      items: [set(2), set(1), { metadata: metadata('old', 'old', 'replaced') }],
    }
  if (path === '/api/v1/namespaces/shop/pods')
    return { items: [pod, { metadata: metadata('web-older', 'older', 'old') }] }
  if (path.endsWith('/events'))
    return {
      items: ['pod-uid', 'older'].map((uid) => ({
        type: 'Warning',
        reason: 'BackOff',
        message: uid,
        lastTimestamp: instant(35),
        involvedObject: { name: 'web-pod', uid, kind: 'Pod' },
      })),
    }
  if (path.endsWith('/configmaps/site-settings'))
    return {
      metadata: metadata('site-settings', 'site'),
      data: { value: 'SENSITIVE' },
    }
}

const target = { kind: 'deployments.apps', name: 'web', uid: 'current' }
test('investigations follow owner UIDs and correlate retained evidence without exposing configuration values', async (t) => {
  const { run, requests } = await fixture(t, objects)
  const data = await run('investigate', target)
  assert.deepEqual(data.warnings, [])
  assert.equal(data.pods.length, 1)
  assert.equal(data.pods[0].cpu, 0.1259)
  assert.equal(data.pods[0].memory, 2621440)
  assert.equal(data.pods[0].restarts, 3)
  assert.equal(data.series.length, 3)
  assert.equal(data.timeline.filter((e) => e.type === 'rollout').length, 2)
  assert.equal(data.timeline.filter((e) => e.type === 'warning').length, 1)
  assert.ok(
    data.timeline.find(
      (e) => e.type === 'config' && e.detail.includes('web env'),
    ),
  )
  for (const type of ['log', 'throttle', 'restart', 'warning'])
    assert.ok(data.timeline.some((e) => e.type === type))
  assert.doesNotMatch(JSON.stringify(data), /older|SENSITIVE/)
  assert.ok(
    requests.find((r) => r.headers.accept.includes('PartialObjectMetadata')),
  )
  assert.ok(requests.every((r) => !r.path.includes('/secrets')))
  const metrics = requests.find((r) => r.path.endsWith('/query_range'))
  assert.match(metrics.params.query, /namespace="shop",pod=~"web-pod"/)
  await assert.rejects(
    run('investigate', { ...target, uid: 'replaced' }),
    /identity changed/,
  )
})

test('partial investigation retains events and current pod logs when history and usage are unavailable', async (t) => {
  const { run } = await fixture(t, (row) => {
    if (row.path === '/api/v1/services') return { items: [] }
    if (row.path.includes('metrics.k8s.io'))
      return { code: 403, message: 'Forbidden' }
    if (row.path.endsWith('/log')) return instant(12) + ' back online\n'
    return objects(row)
  })
  const report = await run('investigate', target)
  assert.equal(report.pods[0].cpu, null)
  assert.deepEqual(report.series, [])
  assert.ok(report.timeline.find((r) => r.detail === 'back online'))
  assert.ok(report.timeline.find((r) => r.type === 'warning'))
  assert.match(report.warnings.join(' '), /Forbidden/)
  assert.match(report.warnings.join(' '), /No historical/)
})

test('marks confirmed absence separately from an installed but unregistered metrics API', async (t) => {
  const { run, services } = await fixture(t, ({ path }) =>
    path.includes('/apis/metrics.k8s.io/') ? { code: 404 } : undefined,
  )
  const check = async () =>
    (await run('discover')).sources.find((s) => s.id === 'metricsServer')
  assert.equal((await check()).status, 'missing')
  services.push(svc('metrics-server', 443))
  assert.equal((await check()).status, 'error')
})

test('investigation falls back to Prometheus and excludes unrelated archived messages', async (t) => {
  const { run, requests } = await fixture(t, (row) => {
    if (
      row.path.includes('metrics-single-server:8428/proxy/api/v1/query_range')
    )
      return { code: 503, message: 'Not ready' }
    if (row.path.endsWith('/select/logsql/query'))
      return [
        {
          _time: instant(10),
          _msg: 'valid',
          'kubernetes.pod_name': 'web-pod',
          'kubernetes.namespace': 'shop',
        },
        {
          _time: instant(10),
          _msg: 'other namespace',
          pod: 'web-pod',
          namespace: 'other',
        },
        {
          _time: instant(10),
          _msg: 'different instance',
          pod: 'web-pod',
          'k8s.pod.uid': 'old',
        },
        {
          _time: instant(600),
          _msg: 'before pod creation',
          pod: 'web-pod',
          namespace: 'shop',
        },
      ]
        .map((x) => JSON.stringify(x))
        .join('\n')
    return objects(row)
  })
  const report = await run('investigate', target)
  assert.equal(report.source, 'prometheus')
  assert.equal(report.series.length, 3)
  assert.match(report.warnings.join(' '), /Trying Prometheus/)
  assert.deepEqual(
    report.timeline.filter((e) => e.type === 'log').map((e) => e.detail),
    ['valid'],
  )
  assert.ok(
    requests.find((r) => r.params.query?.includes('kubernetes.pod_name:in')),
  )
})

test('a reachable empty store does not outrank a working service, explicit selection stays pinned', async (t) => {
  const { run, requests, services } = await fixture(t, ({ path }) => {
    if (path.includes('/services/a-prometheus:'))
      return { code: 503, message: 'unavailable' }
    if (!path.includes('victoria-metrics')) return
    if (path.endsWith('/query'))
      return { status: 'success', data: { resultType: 'vector', result: [] } }
    if (path.endsWith('/query_range'))
      return { status: 'success', data: { resultType: 'matrix', result: [] } }
  })
  services.push(svc('a-prometheus', 9090))
  const { sources } = await run('discover')
  const vm = sources.find((s) => s.id === 'victoriaMetrics')
  assert.equal(vm.status, 'empty')
  assert.equal(vm.reachable, true)
  assert.equal(vm.hasSamples, false)
  const prom = sources.find((s) => s.id === 'prometheus')
  assert.equal(prom.status, 'ready')
  assert.equal(prom.endpoint, 'observe/prometheus-server:80')
  assert.ok(requests.every((r) => !r.params.query?.includes('vector(1)')))
  const data = await run('range', { query: 'up' })
  assert.equal(data.endpoint, prom.endpoint)
  assert.equal(data.series.length, 1)
  const pinned = await run('range', {
    query: 'up',
    source: 'victoriaMetrics',
    endpoint: vm.endpoint,
  })
  assert.deepEqual(pinned.series, [])
  assert.equal(pinned.endpoint, vm.endpoint)
})

test('custom service overrides require a real TCP port, retain fixed paths, and cannot route writes', async (t) => {
  const { run, requests, services } = await fixture(t)
  const custom = svc('redwood', 11111, {
    ports: [
      { port: 11111, name: 'https-console' },
      { port: 20000, protocol: 'UDP' },
    ],
  })
  services.push(custom)
  const args = {
    source: 'prometheus',
    endpoint: 'observe/redwood:11111',
    query: 'up',
  }
  assert.equal((await run('range', args)).endpoint, args.endpoint)
  assert.deepEqual(
    requests.map((r) => r.path),
    [
      '/api/v1/namespaces/observe/services/redwood',
      '/api/v1/namespaces/observe/services/https:redwood:11111/proxy/api/v1/query_range',
    ],
  )
  for (const endpoint of [
    'observe/redwood:20000',
    'observe/redwood:80',
    'observe/alertmanager-elsewhere:9093',
    'observe/redwood:11111/proxy',
    'observe/redwood:0',
  ]) {
    await assert.rejects(run('range', { ...args, endpoint }))
  }
  await assert.rejects(
    run('silence', {
      ...args,
      labels: '{"namespace":"shop"}',
      createdBy: 'ops',
      comment: 'test',
      minutes: 10,
    }),
  )
  assert.ok(requests.every((r) => r.method === 'GET'))
  custom.metadata.labels = { 'app.kubernetes.io/name': 'prometheus' }
  const prom = (await run('discover')).sources.find(
    (s) => s.id === 'prometheus',
  )
  assert.ok(prom.endpoints.includes(args.endpoint))
})

test('reused pod names cannot contribute previous samples, overlapping rates or inflated CFS percentages', async (t) => {
  const { run, requests } = await fixture(t, (row) => {
    const { path, params } = row
    const resource = objects(row)
    if (path === '/api/v1/namespaces/shop/pods') {
      const other = structuredClone(resource.items[0])
      Object.assign(other.metadata, {
        name: 'db-0',
        uid: 'replacement',
        creationTimestamp: instant(380),
      })
      resource.items.push(other)
    }
    if (path.endsWith('/api/v1/query_range')) {
      const end = Number(params.end)
      const sample = (pod, labels, value) => ({
        metric: { namespace: 'shop', pod, ...labels },
        values: [
          [end - 510, '999'],
          [end - 120, String(value)],
          [end - 30, String(value)],
        ],
      })
      const denominator = params.query.includes('cfs_periods_total')
      return {
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            sample('web-pod', { uid: 'pod-uid' }, denominator ? 8 : 2),
            sample('web-pod', {}, 999),
            sample('web-pod', { uid: 'old' }, 999),
            sample('db-0', { pod_uid: 'former' }, 999),
            sample('db-0', {}, denominator ? 2 : 1),
            sample('web-pod', { namespace: 'other' }, 999),
            sample('other', {}, 999),
          ],
        },
      }
    }
    return resource
  })
  const report = await run('investigate', target)
  const history = (unit) =>
    report.series.find((s) => s.unit === unit).points.map((p) => p[1])
  assert.deepEqual(history('cores'), [2, 3])
  assert.deepEqual(history('bytes'), [3, 3])
  assert.deepEqual(history('%'), [25, 30])
  const peak = report.timeline.find((r) => r.type === 'throttle')
  assert.match(peak.detail, /30.00%/)
  assert.match(report.warnings.join(' '), /lifetimes/)
  assert.ok(
    requests
      .filter((r) => r.path.endsWith('query_range'))
      .every((r) => r.params.query.includes('by (namespace,pod,uid,pod_uid')),
  )
})

test('missing pod birth and UID are not evidence of identity', async (t) => {
  const { run } = await fixture(t, (row) => {
    const resource = objects(row)
    if (row.path === '/api/v1/namespaces/shop/pods')
      delete resource.items[0].metadata.creationTimestamp
    if (row.path.endsWith('query_range'))
      return {
        status: 'success',
        data: {
          resultType: 'matrix',
          result: [
            {
              metric: { pod: 'web-pod' },
              values: [[row.params.end - 90, '999']],
            },
          ],
        },
      }
    if (row.path.endsWith('/select/logsql/query'))
      return JSON.stringify({
        _time: instant(10),
        _msg: 'old log',
        pod: 'web-pod',
        namespace: 'shop',
      })
    return resource
  })
  const report = await run('investigate', target)
  assert.deepEqual(report.series, [])
  assert.equal(report.pods[0].cpu, null)
  assert.doesNotMatch(JSON.stringify(report.timeline), /old log|Peak CPU/)
})

test('single pod investigations scope metrics and events by identity', async (t) => {
  const { run, requests } = await fixture(t, (row) => {
    if (row.path.endsWith('/pods/web-pod')) {
      if (row.path.includes('metrics.k8s.io'))
        return {
          metadata: { name: 'web-pod', uid: 'replaced' },
          timestamp: instant(1),
          containers: [{ usage: { cpu: '999' } }],
        }
      return objects({ path: '/api/v1/namespaces/shop/pods' }).items[0]
    }
    return objects(row)
  })
  const report = await run('investigate', {
    name: 'web-pod',
    uid: 'pod-uid',
    kind: 'Pod',
  })
  assert.equal(report.pods[0].cpu, null)
  assert.equal(
    requests.find((r) => r.path.endsWith('/events')).params.fieldSelector,
    'involvedObject.uid=pod-uid',
  )
  assert.ok(!requests.some((r) => r.path.endsWith('/pods')))
})

test('API reachability, metric descriptors and real samples are distinguished', async (t) => {
  const { run } = await fixture(t, ({ path }) => {
    if (path.endsWith('/metrics'))
      return '# HELP requests_total counter\n# TYPE requests_total counter\n'
    if (path.endsWith('/metrics/cadvisor'))
      return '# HELP cpu_total counter\ncpu_total{pod="demo"} 0\n'
    if (path.includes('metrics.k8s.io'))
      return { items: [{ metadata: { name: 'missing' }, containers: [] }] }
    if (path.endsWith('/select/logsql/query')) return ''
    if (path.endsWith('/select/jaeger/api/services')) return { data: [] }
  })
  const { sources } = await run('discover')
  for (const id of [
    'nodeExporter',
    'kubeStateMetrics',
    'metricsServer',
    'victoriaLogs',
    'victoriaTraces',
  ]) {
    const source = sources.find((s) => s.id === id)
    assert.equal(source.reachable, true)
    assert.equal(source.hasSamples, false)
    assert.equal(source.status, 'empty')
  }
  assert.equal(sources.find((s) => s.id === 'kubelet').hasSamples, true)
})
