import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { objects, tools } from '../src/objects.mjs'

function group(name, rows) {
  return {
    metadata: { name },
    versions: [
      {
        version: name === 'autoscaling' ? 'v2' : 'v1',
        resources: Object.entries(rows).map(([resource, kind]) => ({
          resource,
          responseKind: { kind },
          verbs: ['get', 'list'],
          scope: kind === 'CustomResourceDefinition' ? 'Cluster' : 'Namespaced',
        })),
      },
    ],
  }
}
const metadata = {
  name: 'cart',
  uid: 'one',
  namespace: 'shop',
  resourceVersion: '13',
}
const ownerReferences = [
  { kind: 'CronJob', uid: 'one', controller: true, name: 'daily' },
]
const job = {
  apiVersion: 'batch/v1',
  kind: 'Job',
  metadata: { ...metadata, ownerReferences },
  spec: {
    suspend: true,
    selector: { matchLabels: { old: 'yes' } },
    template: {
      metadata: {
        labels: {
          app: 'report',
          'job-name': 'cart',
          'batch.kubernetes.io/controller-uid': 'one',
        },
      },
      spec: { containers: [{ name: 'app', image: 'report:v1' }] },
    },
  },
  status: {
    conditions: [
      { type: 'Failed', status: 'True', reason: 'DeadlineExceeded' },
    ],
  },
}
const crd = {
  spec: {
    names: { kind: 'Store' },
    group: 'example.test',
    scope: 'Namespaced',
    versions: [
      {
        name: 'v1',
        storage: true,
        served: true,
        schema: {
          openAPIV3Schema: {
            properties: {
              spec: {
                type: 'object',
                properties: { size: { type: 'integer' } },
              },
            },
          },
        },
        additionalPrinterColumns: [{ name: 'Size', jsonPath: '.spec.size' }],
      },
    ],
  },
}
async function setup(t) {
  const tmp = await mkdtemp(join(tmpdir(), 'keel-objects-'))
  const config = join(tmp, 'config')
  const writes = []
  const routes = {
    '/api': {
      items: [
        group('', {
          secrets: 'Secret',
          configmaps: 'ConfigMap',
          pods: 'Pod',
          events: 'Event',
        }),
      ],
    },
    '/apis': {
      items: [
        group('apps', { deployments: 'Deployment' }),
        group('batch', { jobs: 'Job', cronjobs: 'CronJob' }),
        group('autoscaling', {
          horizontalpodautoscalers: 'HorizontalPodAutoscaler',
        }),
        group('apiextensions.k8s.io', {
          customresourcedefinitions: 'CustomResourceDefinition',
        }),
        group('example.test', { stores: 'Store' }),
      ],
    },
    '/api/v1/namespaces/shop/secrets/cart': {
      metadata,
      kind: 'Secret',
      data: { token: 'c2VjcmV0' },
    },
    '/api/v1/namespaces/shop/configmaps/cart': {
      metadata,
      kind: 'ConfigMap',
      data: { port: '80' },
      binaryData: { file: 'AA==' },
    },
    '/apis/batch/v1/namespaces/shop/jobs/cart': job,
    '/apis/batch/v1/namespaces/shop/cronjobs/cart': {
      metadata,
      kind: 'CronJob',
      spec: { schedule: '* * * * *', jobTemplate: { spec: job.spec } },
    },
    '/apis/batch/v1/namespaces/shop/jobs': {
      items: [job, { ...job, metadata: { name: 'unrelated' } }],
    },
    '/api/v1/namespaces/shop/pods': {
      items: [
        {
          metadata: {
            name: 'pod',
            ownerReferences: [{ kind: 'Job', uid: 'one' }],
          },
          status: { phase: 'Failed' },
        },
      ],
    },
    '/apis/apiextensions.k8s.io/v1/customresourcedefinitions/stores.example.test':
      crd,
    '/apis/example.test/v1/namespaces/shop/stores/cart': {
      metadata,
      spec: { size: 2 },
      status: { ready: true },
    },
  }
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    function send(value, status = 200) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'GET') {
      let body = ''
      for await (const chunk of req) body += chunk
      const value = JSON.parse(body)
      writes.push({
        pathname,
        query: Object.fromEntries(searchParams),
        method: req.method,
        body: value,
      })
      return send({ metadata: value.metadata ?? metadata })
    }
    if (req.headers.accept.includes('as=Table'))
      return send({
        columnDefinitions: [{ name: 'Size' }],
        rows: [{ cells: [2] }],
      })
    const value = routes[pathname]
    if (!value) return send({ message: 'Unknown path ' + pathname }, 404)
    send(value)
  })
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await rm(tmp, { force: true, recursive: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await writeFile(
    config,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': 'demo',
      clusters: [
        {
          name: 'x',
          cluster: { server: 'http://127.0.0.1:' + server.address().port },
        },
      ],
      contexts: [{ name: 'demo', context: { cluster: 'x', user: 'x' } }],
      users: [{ name: 'x', user: {} }],
    }),
  )
  return {
    writes,
    routes,
    request: (op, kind, extra = {}) =>
      objects({
        op: 'objects.' + op,
        kind,
        name: 'cart',
        config,
        context: 'demo',
        namespace: 'shop',
        objectVersion: '13',
        ...extra,
      }),
  }
}

test('match HPA results by metric identity and report only retained rescale events', async (t) => {
  const { routes, request } = await setup(t)
  const hpa = {
    metadata,
    spec: {
      scaleTargetRef: {
        apiVersion: 'apps/v1',
        kind: 'Deployment',
        name: 'cart',
      },
      maxReplicas: 8,
      metrics: ['cpu', 'memory'].map((name) => ({
        type: 'Resource',
        resource: {
          name,
          target: { type: 'Utilization', averageUtilization: 70 },
        },
      })),
    },
    status: {
      currentReplicas: 3,
      desiredReplicas: 4,
      currentMetrics: [
        {
          type: 'Resource',
          resource: { name: 'memory', current: { averageUtilization: 87 } },
        },
      ],
    },
  }
  routes['/apis/autoscaling/v2/namespaces/shop/horizontalpodautoscalers'] = {
    items: [hpa, { ...hpa, spec: { scaleTargetRef: { name: 'other' } } }],
  }
  routes['/api/v1/namespaces/shop/events'] = {
    items: [
      { metadata, reason: 'SuccessfulRescale', count: 2 },
      { metadata, reason: 'FailedGetResourceMetric' },
    ],
  }
  const rows = await request('scaling', 'deployments.apps')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].metrics[0].current, null)
  assert.equal(rows[0].metrics[1].current.averageUtilization, 87)
  assert.deepEqual(
    rows[0].history.map((r) => r.count),
    [2],
  )
})

test('job reads use owner UID and retry posts a fresh selector-free Job', async (t) => {
  const { writes, request } = await setup(t)
  const cron = await request('jobs', 'cronjobs.batch')
  assert.deepEqual(
    cron.history.map((row) => row.state),
    ['Failed'],
  )
  assert.equal((await request('jobs', 'jobs.batch')).history[0].name, 'pod')
  await request('schedule', 'cronjobs.batch', {
    suspend: false,
    schedule: '0 * * * *',
  })
  assert.deepEqual(writes[0].body, {
    metadata: { resourceVersion: '13' },
    spec: { suspend: false, schedule: '0 * * * *' },
  })
  await assert.rejects(
    request('retry', 'jobs.batch', { uid: 'replaced' }),
    /replaced/,
  )
  await request('retry', 'jobs.batch', { jobName: 'report-2' })
  const write = writes[1]
  assert.equal(write.pathname, '/apis/batch/v1/namespaces/shop/jobs')
  assert.equal(write.method, 'POST')
  assert.equal(write.body.metadata.name, 'report-2')
  assert.equal(write.body.spec.selector, undefined)
  assert.deepEqual(write.body.spec.template.metadata.labels, { app: 'report' })
  assert.equal(write.body.spec.suspend, false)
})

test('secret reads default to metadata, key edits validate encoding and retain unrelated keys', async (t) => {
  const { writes, request } = await setup(t)
  const result = await request('data', 'secrets')
  assert.deepEqual(result.entries, [{ key: 'token', group: 'data', bytes: 6 }])
  assert.equal(
    (await request('data', 'secrets', { includeValues: true })).entries[0]
      .value,
    'c2VjcmV0',
  )
  await assert.rejects(
    request('updateData', 'secrets', { dataChanges: '{"data":{"token":"!"}}' }),
    /base64/,
  )
  await assert.rejects(
    request('updateData', 'secrets', { objectVersion: '12' }),
    /changed/,
  )
  await request('updateData', 'configmaps', {
    dataChanges: '{"data":{"port":"81"}}',
  })
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].body, {
    metadata: { resourceVersion: '13' },
    data: { port: '81' },
  })
})

test('custom resources expose the exact version schema and preview scoped field changes', async (t) => {
  const { writes, request } = await setup(t)
  const view = await request('schema', 'stores.example.test')
  assert.equal(view.schema.properties.spec.properties.size.type, 'integer')
  assert.equal(view.columns[0].value, 2)
  assert.equal(view.values.spec.size, 2)
  const edit = { fieldPath: '/spec/size', fieldJson: '5', preview: true }
  await request('updateField', 'stores.example.test', edit)
  assert.equal(writes[0].query.dryRun, 'All')
  assert.deepEqual(writes[0].body, [
    { op: 'test', path: '/metadata/resourceVersion', value: '13' },
    { op: 'add', path: '/spec/size', value: 5 },
  ])
  await assert.rejects(
    request('updateField', 'stores.example.test', {
      ...edit,
      fieldPath: '/status/ready',
    }),
    /writable/,
  )
  assert.equal(tools.filter((x) => x[4]).length, 4)
})

test('every editor rejects stale versions and replaced resources before writing', async (t) => {
  const { request, writes, routes } = await setup(t)
  assert.equal(
    (await request('jobs', 'cronjobs.batch')).history[0].objectVersion,
    '13',
  )
  assert.equal((await request('data', 'configmaps')).uid, 'one')
  const definition =
    '/apis/apiextensions.k8s.io/v1/customresourcedefinitions/stores.example.test'
  routes[definition] = {
    ...crd,
    metadata: { resourceVersion: '47', uid: 'schema' },
  }
  const kind = 'stores.example.test'
  const schema = await request('schema', kind, { uid: 'one' })
  assert.equal(schema.uid, 'one')
  assert.equal(schema.definitionVersion, '47')
  const fields = {
    fieldPath: '/spec/rules',
    fieldJson: '[{"name":"a","enabled":false,"count":2}]',
  }
  for (const [op, resource, input] of [
    ['schedule', 'cronjobs.batch', { suspend: true }],
    ['retry', 'jobs.batch', {}],
    ['updateField', kind, fields],
    ['updateData', 'configmaps', { dataChanges: '{"data":{"port":"83"}}' }],
  ]) {
    await assert.rejects(
      request(op, resource, { ...input, uid: 'old' }),
      /replaced/,
    )
    await assert.rejects(
      request(op, resource, { ...input, objectVersion: '12' }),
      /changed/,
    )
  }
  await assert.rejects(
    request('updateField', kind, { ...fields, schemaVersion: 'v2' }),
    /version has changed/,
  )
  await assert.rejects(
    request('updateField', kind, { ...fields, definitionVersion: '46' }),
    /definition has changed/,
  )
  assert.equal(writes.length, 0)
  const update = {
    ...fields,
    uid: 'one',
    schemaVersion: 'v1',
    definitionVersion: '47',
  }
  await request('updateField', kind, { ...update, preview: true })
  assert.deepEqual(writes[0].body[1].value, JSON.parse(fields.fieldJson))
  routes[definition].metadata.resourceVersion = '48'
  await assert.rejects(
    request('updateField', kind, update),
    /definition has changed/,
  )
  assert.equal(writes.length, 1)
})

test('nested custom array edits replace, remove or append only at the specified pointer', async (t) => {
  const { request, writes, routes } = await setup(t)
  routes['/apis/example.test/v1/namespaces/shop/stores/cart'].spec.rules = [
    { 'a/b': true },
  ]
  const update = (suffix, extra = {}) =>
    request('updateField', 'stores.example.test', {
      fieldPath: '/spec/rules/' + suffix,
      fieldJson: 'false',
      preview: true,
      ...extra,
    })
  await update('0/a~1b')
  await update('0', { fieldJson: '{"other":true}' })
  await update('-', { fieldJson: '{"other":true}' })
  await update('0', { removeField: true })
  for (const suffix of ['01', '-1', '1', 'length', '-/name'])
    await assert.rejects(update(suffix), /existing array index/)
  await assert.rejects(
    update('-', { removeField: true }),
    /existing array index/,
  )
  assert.deepEqual(
    writes.map((w) => w.body[1]),
    [
      { op: 'add', path: '/spec/rules/0/a~1b', value: false },
      { op: 'replace', path: '/spec/rules/0', value: { other: true } },
      { op: 'add', path: '/spec/rules/-', value: { other: true } },
      { op: 'remove', path: '/spec/rules/0' },
    ],
  )
  assert.ok(
    writes.every((w) => w.query.dryRun === 'All' && w.body[0].value === '13'),
  )
})
