import { useCallback, useEffect, useRef, useState } from 'react'
import { checking } from './permissionStore.js'
import { run } from './bridge.js'

const id = (o) => (o.metadata.namespace || '') + '/' + o.metadata.name
const batch = 100
export function merge(current, events) {
  const rows = new Map(current.items.map((o) => [id(o), o]))
  const deleted = new Set(current.deleted)
  for (const { type, object: o } of events) {
    const k = id(o)
    if (type === 'DELETED') {
      const existing = rows.get(k)
      if (existing && existing.metadata.uid !== o.metadata.uid) continue
      rows.delete(k)
      if (current.cursor) deleted.add(k)
    } else {
      rows.set(k, o)
      deleted.delete(k)
    }
  }
  return { ...current, items: [...rows.values()], deleted, time: new Date() }
}

// A cursor belongs to the original LIST snapshot. Watch changes always win
// over older pages, even when the deleted object was not visible yet.
function append(prev, page, kind) {
  const data = Array.isArray(page) ? page : page.items
  const rows = new Map(prev.items.map((o) => [id(o), o]))
  for (const o of data) {
    if (!rows.has(id(o)) && !prev.deleted.has(id(o)))
      rows.set(id(o), o.kind ? o : { ...o, kind })
  }
  const cursor = page.continueToken || ''
  return {
    ...prev,
    items: [...rows.values()],
    cursor,
    deleted: cursor ? prev.deleted : new Set(),
    time: new Date(),
  }
}
export default function useResources({
  key,
  connected,
  listBlocked,
  watchBlocked,
  holdDenied,
  binding,
  config,
  context,
  kind,
  type,
  namespace,
  version,
  enabled,
  notify,
  refresh,
  restore,
}) {
  const [list, set] = useState({ key: '', items: [] })
  const [busy, loading] = useState(false)
  const [more, appending] = useState(false)
  const [visible, visibility] = useState(!document.hidden)
  const [polling, poll] = useState(false)
  const ref = useRef(),
    latest = useRef(list)
  latest.current = list
  useEffect(() => {
    const change = () => visibility(!document.hidden)
    document.addEventListener('visibilitychange', change)
    return () => document.removeEventListener('visibilitychange', change)
  }, [])
  useEffect(() => {
    if (!connected) return
    if (listBlocked) {
      loading(listBlocked === checking)
      // Keep the original object bound to open dialogs during a grant
      // change. Individual action checks stay live. Clear on close.
      if (listBlocked !== checking)
        set((last) => ({
          key,
          items: holdDenied && last.key === key ? last.items : [],
          error: true,
          denied: listBlocked,
        }))
      return
    }
    const state = {
      args: {
        binding,
        config,
        context,
        kind,
        namespace: type?.namespaced === false ? '' : namespace,
      },
      kind: type?.kind || kind,
      key,
    }
    ref.current = state
    let active = true
    loading(true)
    appending(false)
    poll(false)
    const count =
      restore.current?.count ||
      (latest.current.key === key ? latest.current.items.length : 0)
    async function read() {
      let next = { key, items: [], deleted: new Set(), state }
      do {
        const page = await run({
          ...state.args,
          op: 'list',
          pageSize: batch,
          forDisplay: true,
          continueToken: next.cursor,
        })
        if (!active) return
        if (!next.cursor) state.rv = page.resourceVersion
        next = append(next, page, state.kind)
      } while (next.cursor && next.items.length < count)
      set(next)
    }
    read()
      .catch((e) => {
        if (!active) return
        set((last) => ({
          ...(last.key === key ? last : { key, items: [] }),
          error: true,
        }))
        notify(e, true)
      })
      .finally(() => {
        if (active) loading(false)
      })
    return () => {
      active = false
      ref.current = null
    }
  }, [
    connected,
    key,
    version,
    type?.namespaced,
    notify,
    listBlocked,
    holdDenied,
  ])
  const loadMore = useCallback(() => {
    const { cursor, state } = latest.current
    if (!cursor || !state || ref.current !== state || state.pending) return
    state.pending = true
    appending(true)
    run({
      ...state.args,
      op: 'list',
      pageSize: batch,
      forDisplay: true,
      continueToken: cursor,
    })
      .then((page) => {
        if (ref.current === state) set((old) => append(old, page, state.kind))
      })
      .catch((e) => {
        if (ref.current !== state) return
        if (/HTTP 410\b/.test(e.message)) return refresh()
        set((old) => ({ ...old, error: true }))
        notify(e, true)
      })
      .finally(() => {
        state.pending = false
        if (ref.current === state) appending(false)
      })
  }, [notify, refresh])
  useEffect(() => {
    if (!enabled || !connected || !visible || busy || list.key !== key) return
    const state = list.state
    let timer
    const fallback = () => {
      poll(true)
      timer = setTimeout(refresh, 15000)
    }
    if (listBlocked || watchBlocked === checking) return
    if (!state?.rv || list.error || watchBlocked) {
      fallback()
      return () => clearTimeout(timer)
    }
    poll(false)
    const stop = subscribe(
      state,
      (events) =>
        set((prev) => (prev.state === state ? merge(prev, events) : prev)),
      refresh,
      () => {
        poll(true)
        timer = setTimeout(refresh, 15000)
      },
    )
    return () => {
      clearTimeout(timer)
      stop()
    }
  }, [
    connected,
    listBlocked,
    watchBlocked,
    holdDenied,
    enabled,
    visible,
    busy,
    key,
    list.key,
    list.error,
    list.state,
    refresh,
  ])
  return { list, busy, more, loadMore, polling, visible }
}

export function subscribe(state, update, reset, failed) {
  let alive = true,
    timer
  const session =
    crypto.randomUUID?.() ||
    crypto.getRandomValues(new Uint32Array(4)).join('-')
  async function watch() {
    try {
      while (alive) {
        const r = await run({
          ...state.args,
          op: 'watch',
          session,
          resourceVersion: state.rv,
        })
        if (!alive) return
        if (r.reset) {
          timer = setTimeout(reset, 500)
          return
        }
        state.rv = r.resourceVersion
        if (r.events.length) update(r.events)
        if (r.reconnect) {
          timer = setTimeout(watch, 800)
          return
        }
      }
    } catch {
      if (alive) failed()
    }
  }
  watch()
  return () => {
    alive = false
    clearTimeout(timer)
    run({ op: 'stopWatch', session }).catch(() => {})
  }
}
