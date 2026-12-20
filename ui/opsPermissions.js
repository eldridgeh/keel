import { need } from './permissionStore.js'

// Both SDK streams open with GET. Kubernetes 1.35+ also authorizes
// the equivalent create by default when upgrading a WebSocket.
function streamChecks(namespace, name, subresource) {
  return ['get', 'create'].map((verb) =>
    need(verb, 'pods', namespace, name, subresource),
  )
}

export function execChecks(pod) {
  const { namespace, name } = pod.metadata
  return streamChecks(namespace, name, 'exec')
}

export function forwardChecks(obj) {
  if (!obj) return [] // Local sessions can always be listed and stopped.
  const { namespace, name } = obj.metadata
  if (obj.kind === 'Pod') return streamChecks(namespace, name, 'portforward')
  // The worker resolves a ready pod from the selector when starting
  // the forward. A grant for a single Pod can be used directly on it.
  const kind =
    obj.kind === 'Service' ? 'services' : obj.kind.toLowerCase() + 's.apps'
  return [
    need('get', kind, namespace, name),
    need('list', 'pods', namespace),
    ...streamChecks(namespace, '', 'portforward'),
  ]
}

// Helm v3 discovers releases by label and stores each revision under
// sh.helm.release.v1.<release>.v<revision>. Hook and workload permissions
// depend on the actual chart and remain enforced at execution time.
export function helmChecks(driver, op, namespace, release, revision) {
  if (driver === 'sql' || driver === 'memory') return []
  const kind = ['configmap', 'configmaps'].includes(driver)
    ? 'configmaps'
    : 'secrets'
  const record = (verb, version) =>
    need(
      verb,
      kind,
      namespace,
      release && version
        ? 'sh.helm.release.v1.' + release + '.v' + version
        : '',
    )
  const list = record('list')
  switch (op) {
    case 'releases':
    case 'values':
    case 'history':
      return [list]
    case 'install':
      return [list, record('create'), record('update', 1)]
    case 'upgrade':
      return [
        list,
        record('create'),
        record('update', revision),
        record('update', revision ? Number(revision) + 1 : undefined),
      ]
    case 'rollback':
      return [list, record('get', revision), record('create'), record('update')]
    case 'uninstall':
      return [list, record('get'), record('update', revision), record('delete')]
    default:
      return [] // Repository operations only affect the local Helm cache.
  }
}
