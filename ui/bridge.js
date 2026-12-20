async function request(a, binding = a.binding, signal) {
  signal?.throwIfAborted()
  if (!globalThis.orca?.plugin?.request)
    throw Error('Open Keel in Orca to connect to Kubernetes.')
  const r = await globalThis.orca.plugin.request('keel.request', a, {
    timeoutMs: 120000,
    ...(signal ? { signal } : {}),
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

async function transfer(a, signal) {
  const { binding } = a
  const data = JSON.stringify(a)
  if (data.length > 10000) {
    let id = ''
    for (let i = 0; i < data.length; i += 9800)
      id = (await request({ op: 'upload', id, part: data.slice(i, i + 9800) }))
        .id
    a = { op: 'finish', id }
  }
  let r = await request(
    data.length > 10000 ? a : JSON.parse(data),
    binding,
    signal,
  )
  if (typeof r?.packed !== 'string') return r
  let result = r.packed
  while (r.more) {
    r = await request({ op: 'more', id: r.more }, binding, signal)
    result += r.packed
  }
  return JSON.parse(result)
}

// Bound ordinary panel transfers, including their continuation pages. A slow
// LIST must never queue a handoff behind it. Watch reads have their own lane.
function lane(limit) {
  let active = 0
  const waiting = []
  return async (task) => {
    if (active >= limit) await new Promise((resolve) => waiting.push(resolve))
    else active++
    try {
      return await task()
    } finally {
      if (waiting.length) waiting.shift()()
      else active--
    }
  }
}
const ordinary = lane(6)
const watches = lane(2)
const direct = new Set([
  'send',
  'targets',
  'stopWatch',
  'save',
  'ops.closeShell',
  'ops.stop',
  'ops.exchange',
])
export function run(a, signal) {
  if (direct.has(a.op) || a.op.startsWith('view.')) return transfer(a, signal)
  return (a.op === 'watch' ? watches : ordinary)(() => transfer(a, signal))
}

// One message for concurrent reviews in a single permission store. Each
// authorization decision and failure still belongs to its exact resource.
export function reviewBatch(call) {
  let pending = []
  async function flush() {
    const batch = pending
    pending = []
    try {
      const answers = await call({
        op: 'access.batch',
        checks: batch.map((x) => x.check),
      })
      if (!Array.isArray(answers) || answers.length !== batch.length)
        throw Error('Invalid permission response.')
      answers.forEach((answer, i) => {
        if (answer?.status) batch[i].resolve(answer.status)
        else
          batch[i].reject(Error(answer?.failure || 'Permission check failed.'))
      })
    } catch (error) {
      for (const item of batch) item.reject(error)
    }
  }
  return (check) =>
    new Promise((resolve, reject) => {
      if (!pending.length) queueMicrotask(flush)
      pending.push({ check, resolve, reject })
    })
}
