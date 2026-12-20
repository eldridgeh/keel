import { workspaceViews } from './src/workspace.mjs'
import { openConfig, verifyBinding, withBinding } from './src/client.mjs'
import { feature } from './src/features.mjs'
import { cleanupHelm } from './src/helm.mjs'
import { importConfig } from './src/import.mjs'
import { randomUUID } from 'node:crypto'
import { cluster, closeStreams } from './src/cluster.mjs'
import { ops, cleanup } from './src/ops.mjs'
import { targets, send } from './src/agents.mjs'

const key = 'navigation'
async function route(a, orca, remember) {
  switch (a.op) {
    case 'contexts':
      return openConfig(a.config, a.binding)
    case 'importConfig':
    case 'settings':
    case 'stopWatch':
    case 'ops.closeShell':
    case 'ops.stop':
    case 'ops.forwards':
    case 'targets':
      return dispatch(a, orca, remember)
  }
  if (!a.binding) throw Error('Open Kubeconfig and load contexts to connect.')
  return withBinding(a.binding, async () => {
    await verifyBinding(a.config)
    return dispatch(a, orca, remember)
  })
}
async function dispatch(a, orca, remember) {
  switch (a.op) {
    case 'importConfig':
      return importConfig(a.text)
    case 'settings':
      return (await orca.host.call('storage.get', { key }))?.value ?? {}
    case 'save': {
      if (remember) await remember(a)
      const { config, context, namespace, kind, name, ns, theme, uid } = a
      await orca.host.call('storage.set', {
        key,
        value: {
          config,
          context,
          namespace,
          kind,
          name,
          ns,
          theme,
          uid,
          binding: a.binding,
        },
      })
      await orca.host
        .call('statusBar.update', {
          id: 'cluster',
          text: 'Keel',
          tooltip:
            'Keel · ' + context + ' / ' + (namespace || 'All namespaces'),
        })
        .catch(() => {})
      return true
    }
    case 'targets':
      return targets(orca)
    case 'send':
      return send(a, orca)
    default:
      return a.op.startsWith('ops.')
        ? ops(a, orca)
        : a.op.includes('.')
          ? feature(a)
          : cluster(a)
  }
}

// Orca limits a request to 64 KiB and a response to 1 MiB. Transport
// large JSON values in UTF-16 slices, including lists with >10,000 objects.
const pending = new Map()
function keep(data, kind) {
  const id = randomUUID()
  const timer = setTimeout(() => pending.delete(id), 60000)
  timer.unref()
  pending.set(id, { data, kind, timer })
  return id
}
function take(id, kind) {
  const entry = pending.get(id)
  if (!entry || entry.kind !== kind) throw Error('Transfer expired. Try again.')
  clearTimeout(entry.timer)
  pending.delete(id)
  return entry.data
}
function page(data) {
  const size = 120000
  return {
    packed: data.slice(0, size),
    more: data.length > size ? keep(data.slice(size), 'out') : '',
  }
}

export default function activate(orca, remember) {
  const view = workspaceViews(orca)
  orca.panels.handle('keel.request', async (input) => {
    try {
      if (input.op === 'more') return page(take(input.id, 'out'))
      if (input.op === 'upload') {
        const data = (input.id ? take(input.id, 'in') : '') + input.part
        return { id: keep(data, 'in') }
      }
      const a = input.op === 'finish' ? JSON.parse(take(input.id, 'in')) : input
      if (a.op?.startsWith('view.')) return page(JSON.stringify(await view(a)))
      return page(JSON.stringify((await route(a, orca, remember)) ?? null))
    } catch (e) {
      return {
        failure: String(e?.message || e).slice(0, 8000),
        ...(e.code === 'KEEL_CONFIG_CHANGED' ? { changed: true } : {}),
      }
    }
  })
}
export function deactivate() {
  for (const { timer } of pending.values()) clearTimeout(timer)
  pending.clear()
  closeStreams()
  cleanupHelm()
  cleanup()
}
