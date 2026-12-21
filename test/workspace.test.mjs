import test from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { workspaceViews } from '../src/workspace.mjs'

test('Orca can distinguish the sidebar from the workspace editor by entry path', async () => {
  const { contributes } = JSON.parse(
    await readFile(new URL('../orca-plugin.json', import.meta.url), 'utf8'),
  )
  const panel = contributes.panels.find((p) => p.id === 'keel').entry
  const editor = contributes.customEditors.find((e) => e.id === 'workspace').entry
  assert.notEqual(panel.toLowerCase(), editor.toLowerCase())
  const load = (entry) => readFile(new URL('../' + entry, import.meta.url))
  assert.ok((await load(panel)).equals(await load(editor)), 'Both views need the same UI bundle')
})

test('wide view never falls back to another workspace or overwrites a marker', async (t) => {
  const path = await mkdtemp(join(tmpdir(), 'keel-view-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  let hostId = 'ssh:other'
  const view = workspaceViews({
    host: {
      async call(op) {
        if (op === 'workspace.readContext') return { workspaceId: 'active' }
        if (op === 'workspace.list')
          return {
            workspaces: [
              { id: 'other', path },
              { id: 'active', path, hostId },
            ],
          }
        assert.fail(op)
      },
    },
  })
  const move = () => view({ op: 'view.move', wide: true })
  await assert.rejects(move, /local workspace/)
  assert.deepEqual(await readdir(path), [])
  hostId = 'local'
  const folder = join(path, '.keel')
  await symlink(path, folder)
  await assert.rejects(move, /symbolic links/)
  await rm(folder)
  await mkdir(folder)
  const marker = join(folder, 'Keel.keelview')
  await writeFile(marker, 'user data')
  await assert.rejects(move, /will not replace/)
  assert.equal(await readFile(marker, 'utf8'), 'user data')
})
