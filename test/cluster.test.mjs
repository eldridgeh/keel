import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { cluster } from '../src/cluster.mjs'

const target = {
  context: 'cluster one',
  namespace: 'shop',
  kind: 'deployments.apps',
  name: 'checkout',
}

test('malformed operations fail before contacting the API', async () => {
  for (const [request, error] of [
    [{ op: 'delete', name: '--all' }, /resource name/],
    [{ op: 'get', kind: 'secrets,configmaps' }, /resource type/],
    [{ op: 'scale', replicas: -1 }, /replica count/],
    [{ op: 'runJob', jobName: '--help' }, /job name/],
    [{ op: 'revisions', namespace: '' }, /namespace/],
    [{ op: 'apply', yaml: ' ' }, /manifest/],
    [{ op: 'apply', yaml: 'invalid' }, /apiVersion/],
    [{ op: 'diff', yaml: 'kind: [bad' }, /Invalid YAML/],
  ])
    await assert.rejects(cluster({ ...target, ...request }), error)
})

const deploymentPath = '/apis/apps/v1/namespaces/shop/deployments/checkout'
const deployment = {
  apiVersion: 'apps/v1',
  kind: 'Deployment',
  metadata: {
    name: 'checkout',
    namespace: 'shop',
    uid: 'active',
    resourceVersion: '17',
    managedFields: [{ manager: 'deployment-controller' }],
  },
  spec: { replicas: 1 },
  status: { readyReplicas: 1 },
}
const manifest = JSON.stringify({ ...deployment, spec: { replicas: 2 } })
const sets = [1, 3, 2].map((n) => ({
  metadata: {
    ownerReferences: [
      { kind: 'Deployment', name: 'checkout', uid: n === 3 ? 'old' : 'active' },
    ],
    annotations: { 'deployment.kubernetes.io/revision': String(n) },
  },
  spec: {
    template: {
      metadata: { labels: { app: 'checkout', 'pod-template-hash': 'abc' } },
      spec: { containers: [{ name: 'api', image: 'checkout:v' + n }] },
    },
  },
}))

function group(name, resources) {
  return {
    metadata: { name },
    versions: [
      {
        version: 'v1',
        resources: Object.entries(resources).map(([resource, kind]) => ({
          resource,
          responseKind: { kind },
          verbs: ['list'],
          scope: 'Namespaced',
        })),
      },
    ],
  }
}
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'keel-api-'))
  const config = join(dir, 'config')
  const writes = []
  const server = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, 'http://localhost')
    const send = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(value))
    }
    if (req.method !== 'GET') {
      let data = ''
      for await (const chunk of req) data += chunk
      const body = data ? JSON.parse(data) : undefined
      writes.push({
        method: req.method,
        pathname,
        query: Object.fromEntries(searchParams),
        contentType: req.headers['content-type'],
        body,
      })
      if (body?.metadata?.name === 'blocked')
        return send({ message: 'Field manager conflict' }, 409)
      return send(body || { status: 'Success' })
    }
    if (pathname === '/api')
      return send({
        items: [group('', { events: 'Event', configmaps: 'ConfigMap' })],
      })
    if (pathname === '/apis')
      return send({
        items: [
          group('apps', {
            deployments: 'Deployment',
            replicasets: 'ReplicaSet',
          }),
          group('batch', { cronjobs: 'CronJob', jobs: 'Job' }),
        ],
      })
    if (pathname === deploymentPath) return send(deployment)
    if (pathname === '/apis/apps/v1/namespaces/shop/replicasets') {
      if (!searchParams.get('continue'))
        return send({
          items: sets.slice(0, 2),
          metadata: { continue: 'opaque+/=' },
        })
      if (searchParams.get('continue') === 'opaque+/=')
        return send({ items: sets.slice(2) })
    }
    if (pathname === '/api/v1/namespaces/shop/events')
      return send({
        items: [
          {
            metadata: { creationTimestamp: '2026-01-01T00:00:00Z' },
            reason: 'ScalingReplicaSet',
            type: 'Normal',
            message: 'Scaled',
          },
        ],
      })
    if (pathname === '/apis/batch/v1/namespaces/shop/cronjobs/backup')
      return send({
        kind: 'CronJob',
        apiVersion: 'batch/v1',
        metadata: { name: 'backup', uid: 'cron' },
        spec: {
          jobTemplate: {
            metadata: { labels: { app: 'db' } },
            spec: { template: { spec: { restartPolicy: 'Never' } } },
          },
        },
      })
    return send({ message: 'Missing object' }, 404)
  })
  t.after(async () => {
    server.close()
    server.closeAllConnections()
    await rm(dir, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await writeFile(
    config,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      'current-context': target.context,
      contexts: [
        {
          name: target.context,
          context: { cluster: 'shop', user: 'viewer', namespace: 'shop' },
        },
      ],
      users: [{ name: 'viewer', user: {} }],
      clusters: [
        {
          name: 'shop',
          cluster: { server: 'http://127.0.0.1:' + server.address().port },
        },
      ],
    }),
  )
  return {
    writes,
    request: (op, rest = {}) => cluster({ ...target, config, op, ...rest }),
  }
}

test('manifest permission checks cover pasted lists and require create only for new targets without writing', async (t) => {
  const { writes, request } = await setup(t)
  const config = {
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'settings' },
  }
  const yaml =
    manifest + '\n---\n' + JSON.stringify({ kind: 'List', items: [config] })
  const existing = {
    kind: 'deployments.apps',
    name: 'checkout',
    namespace: 'shop',
  }
  const missing = { kind: 'configmaps', name: 'settings', namespace: 'shop' }
  assert.deepEqual(await request('manifestChecks', { yaml }), [
    { ...existing, verb: 'get' },
    { ...existing, verb: 'patch' },
    { ...missing, verb: 'get' },
    { ...missing, verb: 'patch' },
  ])
  assert.deepEqual(
    await request('manifestChecks', { yaml, checkMissing: true }),
    [{ ...missing, verb: 'create' }],
  )
  await assert.rejects(
    request('manifestChecks', { yaml, namespace: 'prod' }),
    /differs/,
  )
  assert.equal(writes.length, 0)
})

test('dry run and apply send identical desired state, ignoring API bookkeeping and status', async (t) => {
  const { writes, request } = await setup(t)
  assert.equal(await request('diff', { yaml: JSON.stringify(deployment) }), '')
  const diff = await request('diff', { yaml: manifest })
  assert.match(diff, /-\s+replicas: 1/)
  assert.match(diff, /\+\s+replicas: 2/)
  assert.doesNotMatch(diff, /managedFields|readyReplicas|resourceVersion/)
  await request('apply', { yaml: manifest })
  assert.equal(writes[1].method, 'PATCH')
  assert.equal(writes[1].pathname, deploymentPath)
  assert.equal(writes[1].contentType, 'application/apply-patch+yaml')
  assert.deepEqual(writes[1].query, { fieldManager: 'keel', dryRun: 'All' })
  assert.deepEqual(writes[2].query, { fieldManager: 'keel' })
  assert.deepEqual(writes[1].body, writes[2].body)
  assert.deepEqual(writes[2].body, {
    apiVersion: 'apps/v1',
    kind: 'Deployment',
    metadata: { name: 'checkout', namespace: 'shop' },
    spec: { replicas: 2 },
  })
})

test('manifests respect scope, use context defaults and report partial writes', async (t) => {
  const { writes, request } = await setup(t)
  const config =
    'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: settings\n'
  const yaml = config + '---\n' + config.replace('settings', 'blocked')
  await assert.rejects(
    request('apply', { yaml: yaml + '  namespace: prod\n', name: '' }),
    /namespace/,
  )
  assert.equal(writes.length, 0)
  const diff = await request('diff', { yaml: config, namespace: '', name: '' })
  assert.match(diff, /\+\s+kind: ConfigMap/)
  assert.equal(
    writes[0].pathname,
    '/api/v1/namespaces/shop/configmaps/settings',
  )
  await assert.rejects(
    request('apply', { yaml, name: '' }),
    /settings applied[\s\S]*blocked[\s\S]*Field manager conflict/,
  )
})

test('rollbacks use retained revisions from the current owner and replace the whole template', async (t) => {
  const { writes, request } = await setup(t)
  const rows = await request('revisions')
  assert.deepEqual(
    rows.map(
      (r) => r.metadata.annotations['deployment.kubernetes.io/revision'],
    ),
    ['2', '1'],
  )
  await assert.rejects(
    request('rollback', { revision: '3' }),
    /no longer available/,
  )
  await request('rollback', { revision: '1' })
  assert.equal(writes.length, 1)
  const [{ pathname, contentType, body }] = writes
  assert.equal(pathname, deploymentPath)
  assert.equal(contentType, 'application/json-patch+json')
  assert.deepEqual(body[0], {
    op: 'test',
    path: '/metadata/resourceVersion',
    value: '17',
  })
  assert.equal(body[1].op, 'replace')
  assert.equal(body[1].path, '/spec/template')
  assert.deepEqual(body[1].value.metadata.labels, { app: 'checkout' })
  assert.equal(body[1].value.spec.containers[0].image, 'checkout:v1')
})

test('describe combines object state and events, mutations use the correct resource endpoints', async (t) => {
  const { writes, request } = await setup(t)
  const summary = await request('describe')
  assert.match(summary, /Name:\s+checkout/)
  assert.match(summary, /readyReplicas: 1/)
  assert.match(summary, /ScalingReplicaSet/)
  await request('runJob', {
    kind: 'cronjobs.batch',
    name: 'backup',
    jobName: 'backup-manual',
  })
  await request('restart')
  await request('delete')
  const [job, restart, del] = writes
  assert.equal(job.method, 'POST')
  assert.equal(job.pathname, '/apis/batch/v1/namespaces/shop/jobs')
  assert.equal(job.body.metadata.name, 'backup-manual')
  assert.equal(job.body.metadata.ownerReferences[0].uid, 'cron')
  assert.equal(job.body.metadata.labels.app, 'db')
  assert.equal(job.body.spec.template.spec.restartPolicy, 'Never')
  assert.equal(restart.pathname, deploymentPath)
  assert.equal(restart.contentType, 'application/merge-patch+json')
  assert.ok(
    restart.body.spec.template.metadata.annotations[
      'kubectl.kubernetes.io/restartedAt'
    ],
  )
  assert.equal(del.pathname, deploymentPath)
  assert.equal(del.method, 'DELETE')
})
