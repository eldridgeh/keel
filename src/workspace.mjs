import { randomUUID } from 'node:crypto'
import { constants, promises as fs } from 'node:fs'
import { join, isAbsolute } from 'node:path'

const path = '.keel/Keel.keelview'

// Only create our own files. Never overwrite a repository's files or follow
// links. No configuration, credentials or Kubernetes data belongs here.
async function marker(root) {
  const dir = join(root, '.keel')
  await fs.mkdir(dir, { mode: 0o700 }).catch((e) => {
    if (e.code !== 'EEXIST') throw e
  })
  if (!(await fs.lstat(dir)).isDirectory() || (await fs.realpath(dir)) !== dir)
    throw Error('Keel needs a local .keel directory without symbolic links.')
  async function ensure(name, initial, pattern) {
    const file = join(dir, name)
    try {
      await fs.writeFile(file, initial, { flag: 'wx', mode: 0o600 })
      return initial
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
    }
    const handle = await fs.open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const st = await handle.stat()
      if (st.isFile() && st.size <= 128 && st.nlink === 1) {
        const value = await handle.readFile('utf8')
        if (pattern.test(value)) return value
      }
      throw Error('Keel will not replace an existing .keel/' + name + '.')
    } finally {
      await handle.close()
    }
  }
  await ensure('.gitignore', '*\n', /^\*\r?\n?$/)
  return (
    await ensure('Keel.keelview', randomUUID() + '\n', /^[a-f0-9-]{36}\r?\n?$/)
  ).trim()
}

export function workspaceViews(orca) {
  let pending,
    opening = false
  let probe
  async function resume() {
    if (opening || pending || probe) throw Error('A view is already opening.')
    const id = randomUUID()
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        probe = null
        resolve({ available: true })
      }, 750)
      probe = {
        id,
        answer() {
          clearTimeout(timer)
          probe = null
          resolve({ available: false })
        },
      }
      orca.panels.post('keel.probe', { id })
    })
  }
  async function move(a) {
    if (opening || pending) throw Error('A view is already opening.')
    opening = true
    try {
      let target = 'sidebar'
      if (a.wide) {
        const ctx = await orca.host.call('workspace.readContext', {})
        const { workspaces } = await orca.host.call('workspace.list', {})
        const ws = workspaces.find((w) => w.id === ctx?.workspaceId)
        if (
          !ws?.path ||
          !isAbsolute(ws.path) ||
          (ws.hostId != null && ws.hostId !== 'local')
        )
          throw Error(
            'Open a local workspace in Orca Desktop to use the wide view.',
          )
        target = await marker(await fs.realpath(ws.path))
        const result = await orca.host.call('editor.open', {
          workspaceId: ws.id,
          path,
        })
        if (!result?.opened) throw Error('Orca could not open the Keel tab.')
      }
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending = null
          reject(
            Error(
              a.wide
                ? 'Open Keel.keelview with the Keel editor in Orca Desktop.'
                : 'Open Keel in the right sidebar and try again.',
            ),
          )
        }, 6000)
        pending = {
          target,
          selection: a.selection,
          complete() {
            clearTimeout(timer)
            resolve({ moved: true })
          },
        }
        orca.panels.post('keel.move', { target })
      })
    } finally {
      opening = false
    }
  }
  return async (a) => {
    if (a.op === 'view.resume') return resume()
    if (a.op === 'view.present' && probe && probe.id === a.id) probe.answer()
    if (a.op === 'view.move') return move(a)
    if (a.op === 'view.receive' && pending && pending.target === a.target) {
      const ticket = pending
      pending = null
      ticket.complete()
      return { selection: ticket.selection }
    }
    return null
  }
}
