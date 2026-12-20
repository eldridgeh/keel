import test from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate as flush } from 'node:timers/promises'
import {
  permissionStore,
  need,
  anyOf,
  checking,
} from '../ui/permissionStore.js'
import { execChecks, forwardChecks, helmChecks } from '../ui/opsPermissions.js'

test('reviews coalesce, retain names and scopes, and cannot review a different subject', async (t) => {
  const reads = []
  const access = permissionStore(async (req) => {
    reads.push(req)
    return {
      allowed:
        req.namespace === 'demo' &&
        req.name === 'one' &&
        req.subresource === 'scale',
    }
  })
  const review = need('patch', 'deployments.apps', 'demo', 'one', 'scale')
  const checks = [
    { ...review, subject: 'admin', groups: ['system:masters'] },
    { ...review, name: 'two' },
    { ...review, namespace: 'infra' },
    { ...review, subresource: '' },
  ]
  t.after(access.subscribe(checks, () => {}))
  t.after(access.subscribe([review], () => {}))
  assert.equal(access.reason(review), checking)
  await flush()
  assert.equal(reads.length, 4)
  assert.deepEqual(reads[0], { op: 'access.check', ...review })
  assert.equal(access.reason(review), '')
  assert.match(access.reason(checks[1]), /patch deployments\/scale .*two.*demo/)
  assert.match(access.reason(checks[2]), /infra/)
  assert.match(access.reason(checks[3]), /patch deployments /)
  assert.match(access.reason(checks), /two/)
  assert.equal(access.reason(anyOf(...checks)), '')
})

test('review concurrency is bounded and unmounted queues stop requesting', async () => {
  const requested = [],
    finish = []
  const store = permissionStore(
    (a) =>
      new Promise((resolve) => {
        requested.push(a.name)
        finish.push(resolve)
      }),
    { limit: 2 },
  )
  const checks = Array.from({ length: 32 }, (_, i) =>
    need('delete', 'jobs.batch', 'demo', String(i)),
  )
  const stop = store.subscribe(checks, () => {})
  await flush()
  assert.deepEqual(requested, ['0', '1'])
  finish[0]({ allowed: true })
  await flush()
  assert.deepEqual(requested, ['0', '1', '2'])
  stop()
  finish.forEach((resolve) => resolve({ allowed: true }))
  await flush()
  assert.equal(requested.length, 3)
})

test('unavailable, denied and malformed decisions remain distinct and blocked', async (t) => {
  const store = permissionStore(async (a) => {
    if (a.name === 'unavailable') throw Error('Kubernetes HTTP 403')
    return a.name === 'denied' ? { allowed: false, denied: false } : {}
  })
  const checks = ['unavailable', 'denied', 'missing'].map((name) =>
    need('patch', 'widgets.example.org', 'dev', name),
  )
  t.after(store.subscribe(checks, () => {}))
  await flush()
  assert.match(store.reason(checks[0]), /SelfSubjectAccessReviews/)
  assert.match(store.reason(checks[1]), /Missing permission/)
  assert.match(store.reason(checks[2]), /could not confirm/)
})

test('a grant that expires while a form is open disables submission until rechecked', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 })
  let allow,
    count = 0
  const store = permissionStore(
    async () => {
      if (++count === 1) return { allowed: true }
      return new Promise((resolve) => {
        allow = resolve
      })
    },
    { ttl: 50 },
  )
  const check = need('patch', 'deployments.apps', 'demo', 'orders', 'scale')
  t.after(store.subscribe([check], () => {}))
  await flush()
  assert.equal(store.reason(check), '')
  t.mock.timers.tick(51)
  await flush()
  assert.equal(store.reason(check), checking)
  allow({ allowed: false })
  await flush()
  assert.match(store.reason(check), /Missing permission/)
})

test('Pod streams and release storage distinguish verbs, backends, namespaces and release revisions', () => {
  const pod = { kind: 'Pod', metadata: { name: 'worker', namespace: 'ci' } }
  for (const [fn, sub] of [
    [execChecks, 'exec'],
    [forwardChecks, 'portforward'],
  ]) {
    assert.deepEqual(
      fn(pod),
      ['get', 'create'].map((v) => need(v, 'pods', 'ci', 'worker', sub)),
    )
  }
  assert.deepEqual(helmChecks('configmaps', 'history', 'ci'), [
    need('list', 'configmaps', 'ci'),
  ])
  assert.deepEqual(helmChecks('secret', 'upgrade', 'ci', 'runner', 3), [
    need('list', 'secrets', 'ci'),
    need('create', 'secrets', 'ci'),
    need('update', 'secrets', 'ci', 'sh.helm.release.v1.runner.v3'),
    need('update', 'secrets', 'ci', 'sh.helm.release.v1.runner.v4'),
  ])
  assert.deepEqual(helmChecks('secret', 'repoAdd', 'ci'), [])
})
