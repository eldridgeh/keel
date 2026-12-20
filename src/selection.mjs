import { mkdir, writeFile, rename, rm, readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'

const dir = () => join(homedir(), '.config', 'keel')
async function persist(name, content) {
  const folder = dir()
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const temp = join(folder, randomUUID())
  try {
    await writeFile(temp, content, { flag: 'wx', mode: 0o600 })
    await rename(temp, join(folder, name))
  } finally {
    await rm(temp, { force: true })
  }
}

// The manifest accepts a literal executable name. Capture the actual Orca
// worker runtime and the installed bundle location instead of guessing either.
// The launcher reads two plain path lines, never evaluates their contents.
export async function prepare(entry) {
  if (/[\r\n]/.test(process.execPath + entry))
    throw Error('Invalid Orca runtime location')
  await persist('runtime', process.execPath + '\n' + entry + '\n')
}

export async function remember({
  config = '',
  context = '',
  namespace = '',
  ns = '',
  kind = '',
  name = '',
  uid = '',
  view = '',
  viewNamespace = '',
}) {
  await persist(
    'selection.json',
    JSON.stringify({
      config,
      context,
      namespace,
      ns,
      kind,
      name,
      uid,
      view,
      viewNamespace,
    }),
  )
}

export async function selection() {
  try {
    return JSON.parse(await readFile(join(dir(), 'selection.json'), 'utf8'))
  } catch (e) {
    if (e.code === 'ENOENT') return {}
    throw e
  }
}
