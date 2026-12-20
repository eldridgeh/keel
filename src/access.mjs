import { api } from './client.mjs'
import { cluster } from './cluster.mjs'

const string = { type: 'string' }
export const fields = {
  verb: {
    ...string,
    description: 'Kubernetes verb, e.g. get, list, patch or create.',
  },
  subresource: {
    ...string,
    description: 'Optional subresource such as log, exec, scale.',
  },
  subject: {
    ...string,
    description:
      'Optional user or system:serviceaccount:namespace:name. Requires permission to create SubjectAccessReviews.',
  },
  groups: {
    type: 'array',
    items: string,
    description:
      'Exact groups to evaluate with subject. Standard groups are inferred for a service account if omitted.',
  },
}
export const tools = [
  [
    'access.rules',
    'Read my identity and effective rules in a specific namespace. Use access_check for a definitive decision.',
    ['context', 'namespace'],
  ],
  [
    'access.check',
    'Check one action via the Kubernetes authorizer for myself or a named subject. kind is the plural API resource such as deployments.apps.',
    ['context', 'namespace', 'kind', 'verb'],
    ['name', 'subresource', 'subject', 'groups'],
  ],
  [
    'access.bindings',
    'Trace subjects through RoleBindings and ClusterRoleBindings to roles and their rules. An empty namespace includes all namespaces.',
    ['context', 'namespace'],
  ],
]

async function review(a, kind, spec) {
  const apiVersion =
    (kind === 'SelfSubjectReview' ? 'authentication' : 'authorization') +
    '.k8s.io/v1'
  const response = await api(
    a,
    '/apis/' + apiVersion + '/' + kind.toLowerCase() + 's',
    { method: 'POST', body: { apiVersion, kind, spec } },
  )
  if (!response?.status) throw Error('No review status returned by Kubernetes.')
  return response.status
}
export function attributes(a) {
  const [resource, ...tail] = a.kind.split('.')
  if (!/^[a-z0-9-]+$/.test(resource) || !a.verb?.trim())
    throw Error('Provide a plural resource and a verb.')
  return {
    resource,
    group: tail.join('.'),
    namespace: a.namespace || '',
    verb: a.verb,
    subresource: a.subresource || undefined,
    name: a.name || undefined,
  }
}
export function roleLinks(lists) {
  const roles = new Map()
  for (const role of [...lists.roles, ...lists.clusterroles]) {
    const { name, namespace } = role.metadata
    roles.set((namespace || '') + '/' + name, {
      kind: role.kind,
      name,
      namespace,
      rules: role.rules || [],
    })
  }
  const bindings = [...lists.rolebindings, ...lists.clusterrolebindings].map(
    (b) => {
      const { name, namespace } = b.metadata
      const ref = b.roleRef
      const key = (ref.kind === 'Role' ? namespace : '') + '/' + ref.name
      return {
        name,
        namespace,
        kind: b.kind,
        subjects: (b.subjects || []).map((s) =>
          s.kind === 'ServiceAccount' && !s.namespace ? { ...s, namespace } : s,
        ),
        roleRef: ref,
        roleKey: roles.has(key) ? key : null,
      }
    },
  )
  return { bindings, roles: Object.fromEntries(roles) }
}
export async function access(a) {
  switch (a.op) {
    case 'access.check': {
      const resourceAttributes = attributes(a)
      if (!a.subject)
        return review(a, 'SelfSubjectAccessReview', { resourceAttributes })
      const account = a.subject.match(/^system:serviceaccount:([^:]+):[^:]+$/)
      const groups =
        a.groups ??
        (account
          ? [
              'system:authenticated',
              'system:serviceaccounts',
              'system:serviceaccounts:' + account[1],
            ]
          : [])
      return review(a, 'SubjectAccessReview', {
        user: a.subject,
        groups,
        resourceAttributes,
      })
    }
    case 'access.rules': {
      if (!a.namespace?.trim())
        throw Error('Choose one namespace to inspect rules.')
      const [identity, status] = await Promise.all([
        review(a, 'SelfSubjectReview', {})
          .then((x) => ({
            username: x.userInfo?.username,
            groups: x.userInfo?.groups,
          }))
          .catch((e) => ({ error: e.message })),
        review(a, 'SelfSubjectRulesReview', { namespace: a.namespace }),
      ])
      return { identity, ...status }
    }
    case 'access.bindings': {
      const gaps = []
      const lists = await Promise.all(
        ['roles', 'clusterroles', 'rolebindings', 'clusterrolebindings'].map(
          async (key) => {
            try {
              return [
                key,
                await cluster({
                  config: a.config,
                  context: a.context,
                  op: 'list',
                  kind: key + '.rbac.authorization.k8s.io',
                  namespace: key.startsWith('cluster') ? '' : a.namespace,
                }),
              ]
            } catch (e) {
              gaps.push({ resource: key, message: e.message })
              return [key, []]
            }
          },
        ),
      )
      return { ...roleLinks(Object.fromEntries(lists)), gaps }
    }
    default:
      throw Error('Unknown permission review.')
  }
}
