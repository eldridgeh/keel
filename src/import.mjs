import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { mkdir, writeFile, unlink } from 'node:fs/promises'
import { cluster } from './cluster.mjs'

// An explicit import is a copy. Never overwrite the default file or store
// kubeconfig bytes in the plugin settings. Keep parse errors free of input.
export async function importConfig(text) {
  if (typeof text !== 'string' || !text.trim())
    throw Error('Paste a kubeconfig to import.')
  const folder = join(homedir(), '.kube', 'keel')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  const config = join(folder, randomUUID() + '.yaml')
  await writeFile(config, text, { flag: 'wx', mode: 0o600 })
  try {
    const result = await cluster({ op: 'contexts', config })
    if (!result.contexts.length) throw Error()
    return { config, ...result }
  } catch {
    await unlink(config)
    throw Error(
      'Cannot load this kubeconfig. Check the format and include at least one context.',
    )
  }
}
