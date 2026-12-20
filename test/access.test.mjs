import { test } from 'node:test'
import assert from 'node:assert/strict'
import { attributes, roleLinks, access } from '../src/access.mjs'
test('a namespaced binding can refer to a ClusterRole with a same-named Role nearby', () => {
  const ref = { kind: 'ClusterRole', name: 'reader' }
  const { roles, bindings } = roleLinks({
    roles: [
      {
        metadata: { namespace: 'api', name: 'reader' },
        kind: 'Role',
        rules: [],
      },
    ],
    clusterroles: [
      {
        metadata: { name: 'reader' },
        kind: 'ClusterRole',
        rules: [{ verbs: ['list'] }],
      },
    ],
    rolebindings: [
      {
        metadata: { namespace: 'api', name: 'view' },
        kind: 'RoleBinding',
        subjects: [{ name: 'bot', kind: 'ServiceAccount' }],
        roleRef: ref,
      },
    ],
    clusterrolebindings: [],
  })
  assert.equal(bindings[0].subjects[0].namespace, 'api')
  assert.equal(bindings[0].namespace, 'api')
  assert.deepEqual(roles[bindings[0].roleKey].rules[0].verbs, ['list'])
})
test('access reviews distinguish groups, namespaces and subresources', async () => {
  assert.deepEqual(
    attributes({
      kind: 'deployments.apps',
      verb: 'get',
      namespace: 'edge',
      name: 'api',
      subresource: 'scale',
    }),
    {
      resource: 'deployments',
      verb: 'get',
      namespace: 'edge',
      name: 'api',
      subresource: 'scale',
      group: 'apps',
    },
  )
  assert.equal(attributes({ kind: 'nodes', verb: 'list' }).group, '')
  await assert.rejects(
    access({ op: 'access.rules', namespace: '' }),
    /one namespace/,
  )
})
