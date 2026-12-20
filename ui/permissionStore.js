export const checking = 'Checking Kubernetes permissions…'
export function need(verb, kind, namespace = '', name = '', subresource = '') {
  return {
    verb,
    kind,
    namespace: namespace || '',
    name: name || '',
    subresource: subresource || '',
  }
}
export const anyOf = (...choices) => ({ any: choices.filter(Boolean) })

function explain(check) {
  const { verb, kind, namespace, name, subresource } = check
  const [resource, ...group] = kind.split('.')
  const target =
    resource +
    (subresource ? '/' + subresource : '') +
    (group.length ? ' (' + group.join('.') + ')' : '')
  return (
    verb +
    ' ' +
    target +
    (name ? ' “' + name + '”' : '') +
    (namespace ? ' in namespace ' + namespace : ' at cluster scope')
  )
}

// Each store belongs to one verified kubeconfig and context. Every review is
// for the caller, never for a subject typed in the Permissions inspector.
export function permissionStore(call, { limit = 6, ttl = 60000 } = {}) {
  const entries = new Map()
  const queue = new Set()
  let active = true
  let running = 0
  function drain() {
    while (active && running < limit && queue.size) {
      const entry = queue.values().next().value
      queue.delete(entry)
      if (!entry.listeners.size) continue
      running++
      entry.pending = true
      const action = explain(entry.check)
      Promise.resolve()
        .then(() => call({ op: 'access.check', ...entry.check }))
        .then((status) => {
          if (status?.allowed === true) return ''
          if (
            status?.allowed === false &&
            (!status.evaluationError || status.denied)
          )
            return 'Missing permission to ' + action + '.'
          return 'Kubernetes could not confirm permission to ' + action + '.'
        })
        .catch((error) => {
          const detail = /HTTP 403\b/.test(error?.message)
            ? 'This identity cannot create SelfSubjectAccessReviews.'
            : 'Refresh to try again.'
          return 'Could not verify permission to ' + action + '. ' + detail
        })
        .then((reason) => {
          running--
          entry.pending = false
          entry.reason = reason
          entry.expires = Date.now() + ttl
          if (entry.listeners.size) schedule(entry)
          else prune()
          for (const update of [...entry.listeners]) update()
          drain()
        })
    }
  }
  function prune() {
    if (entries.size < 512) return
    for (const [id, e] of entries) {
      if (!e.listeners.size && !e.pending) entries.delete(id)
      if (entries.size < 384) break
    }
  }
  function schedule(entry) {
    clearTimeout(entry.timer)
    if (!active || entry.pending || !entry.listeners.size) return
    const after = entry.expires - Date.now()
    if (after <= 0) {
      // Recheck mutations before re-enabling them. Background read
      // refreshes keep the current view in place until an answer arrives.
      const { verb, subresource } = entry.check
      if (
        entry.reason === '' &&
        (!['get', 'list', 'watch'].includes(verb) ||
          ['exec', 'portforward'].includes(subresource))
      ) {
        entry.reason = checking
        for (const update of [...entry.listeners]) update()
      }
      queue.add(entry)
      drain()
    } else entry.timer = setTimeout(() => schedule(entry), after)
  }
  function evaluate(check, used) {
    if (!check) return ''
    if (Array.isArray(check) || check.any) {
      const alternatives = !!check.any
      const checks = alternatives ? check.any : check
      let first = '',
        waiting = false
      for (const item of checks) {
        const result = evaluate(item, used)
        if (result === checking) {
          waiting = true
          // Probe alternatives lazily, so a terminal picker for hundreds
          // of pods doesn't issue hundreds of reviews on open.
          if (alternatives) break
        } else if (alternatives && !result) return ''
        else if (result) {
          if (!alternatives) return result
          first ||= result
        }
      }
      return waiting ? checking : first
    }
    if (check.unresolved) return check.unresolved
    if (!check.verb || !check.kind) return 'Choose a resource to check access.'
    const request = need(
      check.verb,
      check.kind,
      check.namespace,
      check.name,
      check.subresource,
    )
    const key = JSON.stringify(request)
    if (used) used.set(key, request)
    const entry = entries.get(key)
    if (!entry || (!entry.listeners.size && entry.expires <= Date.now()))
      return checking
    return entry.reason
  }
  function subscribe(checks, listener) {
    let previous = new Set()
    function update() {
      const used = new Map()
      for (const check of checks) evaluate(check, used)
      const next = new Set()
      for (const [key, check] of used) {
        let entry = entries.get(key)
        if (!entry) {
          entry = { check, reason: checking, expires: 0, listeners: new Set() }
          entries.set(key, entry)
        }
        next.add(entry)
        if (!previous.has(entry)) {
          entry.listeners.add(update)
          if (entry.listeners.size === 1) {
            if (entry.expires <= Date.now()) entry.reason = checking
            schedule(entry)
          }
        }
      }
      for (const entry of previous) if (!next.has(entry)) release(entry)
      previous = next
      listener()
    }
    function release(entry) {
      entry.listeners.delete(update)
      if (!entry.listeners.size) {
        clearTimeout(entry.timer)
        queue.delete(entry)
      }
    }
    update()
    return () => {
      for (const entry of previous) release(entry)
      prune()
    }
  }
  function setActive(value) {
    if (value === active) return
    active = value
    queue.clear()
    for (const entry of entries.values()) schedule(entry)
  }
  return { setActive, subscribe, reason: (check) => evaluate(check) }
}
