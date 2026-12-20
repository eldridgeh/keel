async function request(a, binding = a.binding) {
  if (!globalThis.orca?.plugin?.request)
    throw Error('Open Keel in Orca to connect to Kubernetes.')
  const r = await globalThis.orca.plugin.request('keel.request', a, {
    timeoutMs: 120000,
  })
  if (r?.failure) {
    if (
      r.changed &&
      binding &&
      typeof globalThis.dispatchEvent === 'function'
    ) {
      globalThis.dispatchEvent(
        new CustomEvent('keel:configChanged', { detail: binding }),
      )
    }
    throw Error(r.failure)
  }
  return r
}

export async function run(a) {
  const { binding } = a
  const data = JSON.stringify(a)
  if (data.length > 10000) {
    let id = ''
    for (let i = 0; i < data.length; i += 9800)
      id = (await request({ op: 'upload', id, part: data.slice(i, i + 9800) }))
        .id
    a = { op: 'finish', id }
  }
  let r = await request(data.length > 10000 ? a : JSON.parse(data), binding)
  if (typeof r?.packed !== 'string') return r
  let result = r.packed
  while (r.more) {
    r = await request({ op: 'more', id: r.more })
    result += r.packed
  }
  return JSON.parse(result)
}
