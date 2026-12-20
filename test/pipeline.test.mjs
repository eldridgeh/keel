import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { parse, stringify } from 'yaml'
import { pipeline, tools } from '../src/pipeline.mjs'
import { components } from '../src/monitor.mjs'
import { pinnedChart } from '../src/helm.mjs'
import { rules } from '../src/collector.mjs'

const target = { context: 'development', namespace: 'observe' }
const preview = { ...target, op: 'pipeline.preview', createNamespace: true }
const prefix = '/api/v1/namespaces/observe'
const ports = {
  metricsServer: 443,
  nodeExporter: 9100,
  kubeStateMetrics: 8080,
  prometheus: 80,
  victoriaMetrics: 8428,
  victoriaLogs: 9428,
  victoriaTraces: 10428,
  alertmanager: 9093,
}
const missing = () => {
  throw Object.assign(Error('Missing'), { statusCode: 404 })
}

function fixture() {
  const writes = []
  const resources = new Map()
  const releases = []
  const source = Object.fromEntries(
    components.map((c) => [c.id, { id: c.id, status: 'missing' }]),
  )
  const state = {
    writes,
    resources,
    releases,
    source,
    remoteWrite: true,
    server: 'https://api.invalid',
  }
  function service(id, name, namespace = target.namespace) {
    return {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name, namespace },
      spec: {
        selector: { app: name },
        ports: [{ port: ports[id], name: 'http' }],
      },
    }
  }
  state.existing = (id, name, namespace) => {
    const obj = service(id, name, namespace)
    obj.metadata.uid = name + '-uid'
    const path =
      '/api/v1/namespaces/' + obj.metadata.namespace + '/services/' + name
    resources.set(path, obj)
    Object.assign(source[id], {
      endpoint: obj.metadata.namespace + '/' + name + ':' + ports[id],
      status: 'ready',
    })
    return obj
  }
  const deps = {
    discover: async () => ({
      sources: Object.values(source),
      warnings: [],
      releases,
    }),
    server: async () => state.server,
    info: async () => ({ server: state.server, gitVersion: 'v1.35.0' }),
    getValues: async ({ release }) =>
      releases.find((r) => r.name === release).values,
    run: async (a, chart) => {
      if (a.op === 'monitor.preview')
        return stringify(service(chart.id, a.release))
      writes.push([a.op, chart.id, a.values])
      let record = releases.find((r) => r.name === a.release)
      if (a.op === 'monitor.install') {
        assert.equal(record, undefined)
        record = {
          name: a.release,
          namespace: a.namespace,
          chart: chart.chart + '-' + chart.version,
          revision: 0,
        }
        releases.push(record)
      } else {
        assert.equal(a.op, 'monitor.upgrade')
        assert.deepEqual(a.expectedRelease, {
          revision: record.revision,
          status: record.status,
          updated: record.updated,
          values: parse(record.values),
        })
      }
      record.revision++
      record.updated = 'rev-' + record.revision
      record.values = a.values
      if (state.fail === chart.id) {
        record.status = 'failed'
        source[chart.id].status = 'installed'
        throw Error('admission denied')
      }
      record.status = 'deployed'
      state.existing(chart.id, a.release).metadata.annotations = {
        'meta.helm.sh/release-name': a.release,
      }
    },
    request: async (a, path, { method, body, headers } = {}) => {
      if (path.includes('/secrets/'))
        assert.match(headers.Accept, /PartialObjectMetadata/)
      if (path.includes('/metrics.k8s.io/')) return { items: [] }
      if (!method) return resources.get(path) || missing()
      if (method === 'PATCH' && state.blocked === body.kind)
        throw Error('field conflict')
      writes.push([method, path, body])
      const url =
        path.split('?')[0] + (method === 'POST' ? '/' + body.metadata.name : '')
      if (method === 'PATCH') {
        assert.equal(headers['Content-Type'], 'application/apply-patch+yaml')
        assert.ok(!path.includes('force'))
        assert.equal(
          body.metadata.resourceVersion,
          resources.get(url)?.metadata.resourceVersion,
        )
      }
      const obj = structuredClone(body)
      Object.assign(obj.metadata, {
        uid: url,
        resourceVersion: String(writes.length),
        generation: 1,
      })
      obj.status = {
        observedGeneration: 1,
        readyReplicas: 1,
        updatedReplicas: 1,
        desiredNumberScheduled: 1,
        updatedNumberScheduled: 1,
        numberReady: 1,
      }
      resources.set(url, obj)
      return obj
    },
    proxy: async (a, path) => {
      if (path.endsWith('/api/v1/status/flags'))
        return {
          data: { 'web.enable-remote-write-receiver': state.remoteWrite },
        }
      if (path.endsWith('/rules'))
        return {
          status: 'success',
          data: {
            groups: [{ rules: rules.map((name) => ({ name, health: 'ok' })) }],
          },
        }
      if (path.endsWith('/alerts')) return []
      const q = new URL(path, 'https://api.invalid').searchParams.get('query')
      assert.match(q, /observe/)
      if (path.includes('/logsql/')) {
        if (!state.samples) return ''
        return JSON.stringify({
          _time: 'now',
          span_id: '1234',
          _msg: 'private body',
        })
      }
      const row = { metric: {}, value: [0, '2'] }
      const result = state.samples && !q.includes('last_over_time') ? [row] : []
      return { status: 'success', data: { result } }
    },
  }
  return { state, deps }
}

async function apply(deps, plan, request = preview) {
  const job = await pipeline(
    { ...request, op: 'pipeline.install', confirmation: plan.confirmation },
    deps,
  )
  assert.equal(job.done, false)
  const status = {
    ...target,
    op: 'pipeline.status',
    operationId: job.operationId,
  }
  await assert.rejects(
    pipeline({ ...status, context: 'unrelated' }, deps),
    /unavailable/,
  )
  for (let n = 0; n < 100; n++) {
    await setImmediate()
    const result = await pipeline(status, deps)
    if (result.done) return result
  }
  assert.fail('Operation did not finish')
}

test('review renders a full pipeline without writes, then distinguishes readiness from data', async () => {
  const { state, deps } = fixture()
  const plan = await pipeline(preview, deps)
  assert.equal(plan.components.length, 7)
  assert.equal(
    plan.components.every((c) => c.action === 'install'),
    true,
  )
  assert.equal(plan.otlp, 'http://keel-otel.observe.svc:4318')
  assert.ok(plan.resources.some((o) => o.kind === 'ClusterRoleBinding'))
  assert.ok(plan.resources.some((o) => o.kind === 'Namespace'))
  assert.match(plan.warnings.join(' '), /nodes\/proxy/)
  assert.equal(state.writes.length, 0)
  assert.deepEqual(
    tools.filter((t) => t[4]).map((t) => t[0]),
    ['pipeline.install'],
  )
  const first = await apply(deps, plan)
  assert.equal(first.installed, true, first.warnings.join(' '))
  assert.ok(first.checks.some((c) => c.status === 'ready'))
  assert.ok(first.checks.some((c) => c.status === 'pending'))
  assert.ok(first.checks.every((c) => !['error', 'data'].includes(c.status)))
  state.samples = true
  const second = await pipeline({ ...target, op: 'pipeline.verify' }, deps)
  for (const name of [
    'Node Exporter',
    'Pod logs',
    'Application traces',
    'Container CPU',
  ])
    assert.equal(second.checks.find((c) => c.name === name).status, 'data')
  assert.ok(!JSON.stringify(second).includes('private body'))
  state.writes.length = 0
  const repair = await pipeline(preview, deps)
  assert.ok(repair.components.every((c) => c.action === 'reuse'))
  assert.equal((await apply(deps, repair)).installed, true)
  assert.ok(
    state.writes.length > 0 &&
      state.writes.every(([method]) => method === 'PATCH'),
  )
})

test('new destination, changed cluster, missing permissions or unowned collision block stale plans', async () => {
  const { state, deps } = fixture()
  const plan = await pipeline(preview, deps)
  const obj = state.existing('victoriaLogs', 'logs', 'ops')
  assert.equal((await apply(deps, plan)).installed, false)
  const next = await pipeline(preview, deps)
  assert.equal(
    next.components.find((c) => c.id === 'victoriaLogs').endpoint,
    'ops/logs:9428',
  )
  obj.metadata.uid = 'changed'
  assert.equal((await apply(deps, next)).installed, false)
  const current = await pipeline(preview, deps)
  state.server = 'https://other.invalid'
  assert.equal((await apply(deps, current)).installed, false)
  state.source.victoriaMetrics.status = 'denied'
  await assert.rejects(pipeline(preview, deps), /Cannot safely reuse/)
  state.source.victoriaMetrics.status = 'missing'
  state.resources.set(prefix + '/services/keel-otel', { metadata: {} })
  await assert.rejects(pipeline(preview, deps), /outside this pipeline/)
  state.resources.delete(prefix + '/services/keel-otel')
  state.resources.set(
    '/apis/rbac.authorization.k8s.io/v1/clusterroles/keel-vmagent',
    {
      metadata: { labels: { 'keel.orca.dev/pipeline': 'other' } },
    },
  )
  await assert.rejects(pipeline(preview, deps), /already exists in other/)
  assert.equal(state.writes.length, 0)
})

test('failed releases are resumable without reinstalling completed work', async () => {
  const { deps, state } = fixture()
  state.fail = 'victoriaLogs'
  const result = await apply(deps, await pipeline(preview, deps))
  assert.equal(result.installed, false)
  assert.match(result.warnings[0], /admission denied/)
  assert.ok(result.completed.includes('Install VictoriaMetrics'))
  state.fail = ''
  state.writes.length = 0
  const retry = await pipeline(preview, deps)
  assert.equal(
    retry.components.find((c) => c.id === 'victoriaLogs').action,
    'repair',
  )
  assert.equal((await apply(deps, retry)).installed, true)
  assert.deepEqual(state.writes[0].slice(0, 2), [
    'monitor.upgrade',
    'victoriaLogs',
  ])
})

test('automatic mode reuses a writable Prometheus and protects existing routing', async () => {
  const { deps, state } = fixture()
  state.existing('prometheus', 'prom', 'infra')
  state.existing('alertmanager', 'notifications', 'infra')
  const plan = await pipeline(preview, deps)
  assert.equal(plan.metricsStore, 'prometheus')
  assert.match(plan.notifications, /unchanged/)
  await assert.rejects(
    pipeline({ ...preview, disableWebhook: true }, deps),
    /routing/,
  )
  state.remoteWrite = false
  await assert.rejects(
    pipeline({ ...preview, metricsStore: 'prometheus' }, deps),
    /receiver/,
  )
  assert.equal((await pipeline(preview, deps)).metricsStore, 'victoriaMetrics')
})

test('explicit webhook only mounts the selected Secret key, omission preserves it and opt-out removes it', async () => {
  const { deps, state } = fixture()
  const request = { ...preview, webhookSecret: 'hooks' }
  await assert.rejects(pipeline(request, deps), /Create the webhook Secret/)
  state.resources.set(prefix, { metadata: { uid: 'ns' } })
  state.resources.set(prefix + '/secrets/hooks', {
    metadata: { name: 'hooks' },
  })
  const plan = await pipeline(request, deps)
  assert.equal((await apply(deps, plan, request)).installed, true)
  const release = state.releases.find((r) => r.name === 'keel-alertmanager')
  const values = parse(release.values)
  assert.equal(values.extraVolumes[0].secret.items[0].key, 'url')
  assert.equal(
    values.config.receivers[0].webhook_configs[0].url_file,
    '/etc/keel-webhook/url',
  )
  assert.equal((await pipeline(preview, deps)).webhookSecret, 'hooks')
  const clear = { ...preview, disableWebhook: true }
  const remove = await pipeline(clear, deps)
  assert.equal(
    remove.components.find((c) => c.id === 'alertmanager').action,
    'repair',
  )
  assert.equal((await apply(deps, remove, clear)).installed, true)
  assert.equal(parse(release.values).extraVolumes, undefined)
  release.values += 'externalSettings: true\n'
  await assert.rejects(pipeline(request, deps), /custom values/)
})

test(
  'render each pinned archive with the complete pipeline values using local Helm',
  {
    skip: !process.env.KEEL_TEST_PIPELINE_CHARTS || !process.env.KEEL_HELM_PATH,
  },
  async (t) => {
    const { deps, state } = fixture()
    state.resources.set(prefix, { metadata: { uid: 'ns' } })
    state.resources.set(prefix + '/secrets/hooks', {
      metadata: { name: 'hooks' },
    })
    t.mock.method(
      globalThis,
      'fetch',
      async (url) =>
        new Response(
          await readFile(
            join(process.env.KEEL_TEST_PIPELINE_CHARTS, url.split('/').pop()),
          ),
        ),
    )
    const rendered = new Map()
    deps.run = async (a, chart, version) => {
      const yaml = await pinnedChart(a, chart, version)
      rendered.set(chart.id, yaml)
      return yaml
    }
    for (const metricsStore of ['victoriaMetrics', 'prometheus']) {
      const request = { ...preview, metricsStore, webhookSecret: 'hooks' }
      const plan = await pipeline(request, deps)
      assert.ok(plan.resources.some((r) => r.storage.length))
      assert.ok(
        plan.components.every((c) => c.endpoint.startsWith('observe/keel-')),
      )
      assert.equal(
        (await pipeline(request, deps)).confirmation,
        plan.confirmation,
      )
    }
    assert.equal(rendered.size, 8)
    assert.match(
      rendered.get('alertmanager'),
      /url_file: \/etc\/keel-webhook\/url/,
    )
    assert.match(
      rendered.get('prometheus'),
      /--web.enable-remote-write-receiver/,
    )
    assert.doesNotMatch(rendered.get('prometheus'), /job_name: kubernetes/)
    assert.doesNotMatch(rendered.get('kubeStateMetrics'), /^\s*- secrets$/m)
  },
)

test('a conflict during collection leaves a resumable inventory and never forces fields', async () => {
  const { state, deps } = fixture()
  state.blocked = 'Deployment'
  const first = await apply(deps, await pipeline(preview, deps))
  assert.equal(first.installed, false)
  assert.match(first.warnings[0], /field conflict/)
  assert.ok(first.completed.includes('Apply Service keel-vmagent'))
  state.blocked = ''
  const next = await pipeline(preview, deps)
  assert.ok(next.components.every((c) => c.action === 'reuse'))
  assert.equal((await apply(deps, next)).installed, true)
})

test('a kubeconfig switched during installation stops the next write', async () => {
  const { state, deps } = fixture()
  const plan = await pipeline(preview, deps)
  deps.server = async () =>
    state.writes.length ? 'https://changed.invalid' : state.server
  const job = await apply(deps, plan)
  assert.equal(job.installed, false)
  assert.match(job.warnings[0], /kubeconfig target changed/)
  assert.equal(state.writes.length, 1)
})
