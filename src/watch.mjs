import { api, resource, pathFor } from './client.mjs'
import { createInterface } from 'node:readline'

// A UI request waits for the next set of changes, not a new LIST. The API
// stream remains open across panel requests. Slow consumers trigger a relist.
const feeds = new Map()
function stop(id) {
  const f = feeds.get(id)
  if (!f) return
  feeds.delete(id)
  clearTimeout(f.idle)
  f.abort.abort()
  f.wake?.()
}
export function closeWatches() {
  for (const id of feeds.keys()) stop(id)
}
export function displayItem(item, d) {
  item.kind ||= d.kind
  item.apiVersion ||= d.apiVersion
  if (item.metadata) delete item.metadata.managedFields
  if (item.kind === 'Secret') {
    delete item.data
    delete item.stringData
    if (item.metadata?.annotations)
      delete item.metadata.annotations[
        'kubectl.kubernetes.io/last-applied-configuration'
      ]
  }
  return item
}
async function listen(a, f) {
  try {
    const d = await resource(a)
    const q = new URLSearchParams({
      watch: 'true',
      allowWatchBookmarks: 'true',
      resourceVersion: f.rv,
      timeoutSeconds: '240',
    })
    if (a.selector) q.set('labelSelector', a.selector)
    if (a.fieldSelector) q.set('fieldSelector', a.fieldSelector)
    const stream = await api(a, pathFor(d, a.namespace) + '?' + q, {
      stream: true,
      signal: f.abort.signal,
    })
    const lines = createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of lines) {
        if (!line.trim()) continue
        const { type, object } = JSON.parse(line)
        if (type === 'ERROR')
          throw Object.assign(Error(object.message || 'Watch interrupted.'), {
            statusCode: object.code,
          })
        if (!object?.metadata?.resourceVersion)
          throw Error('Missing resource version in watch.')
        f.rv = object.metadata.resourceVersion
        if (type === 'BOOKMARK') continue
        if (!['ADDED', 'MODIFIED', 'DELETED'].includes(type)) continue
        const id = object.metadata.namespace + '/' + object.metadata.name
        f.changes.set(id, { type, object: displayItem(object, d) })
        if (f.changes.size > 1000) {
          f.reset = true
          break
        }
        f.wake?.()
      }
    } finally {
      lines.close()
      stream.destroy()
    }
  } catch (e) {
    if (e.statusCode === 410) f.reset = true
    else if (!f.abort.signal.aborted)
      f.error = e.message || 'Watch interrupted.'
  } finally {
    f.ended = true
    f.wake?.()
  }
}
export async function watch(a) {
  const id = a.session
  if (!id) throw Error('Missing watch identifier.')
  if (a.op === 'stopWatch') {
    stop(id)
    return true
  }
  const key = JSON.stringify([
    a.config,
    a.context,
    a.kind,
    a.namespace,
    a.selector,
    a.fieldSelector,
  ])
  let f = feeds.get(id)
  if (f && f.key !== key) throw Error('Watch scope changed.')
  if (!f) {
    if (!a.resourceVersion) throw Error('Missing initial resource version.')
    f = {
      key,
      rv: a.resourceVersion,
      abort: new AbortController(),
      changes: new Map(),
    }
    feeds.set(id, f)
    void listen(a, f)
  }
  if (f.wake) throw Error('This watch is already being read.')
  clearTimeout(f.idle)
  f.idle = setTimeout(() => stop(id), 60000)
  f.idle.unref()
  if (!f.ended && !f.changes.size)
    await new Promise((resolve) => {
      const timer = setTimeout(resolve, 18000)
      f.wake = () => {
        clearTimeout(timer)
        resolve()
      }
    })
  f.wake = null
  if (!f.ended && f.changes.size) await new Promise((r) => setTimeout(r, 100))
  const events = Array.from(f.changes.values())
  f.changes.clear()
  if (f.ended) stop(id)
  if (f.error) throw Error(f.error)
  return {
    resourceVersion: f.rv,
    events,
    reset: !!f.reset,
    reconnect: !!f.ended,
  }
}
