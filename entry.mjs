import { fileURLToPath } from 'node:url'
import activate from './main.mjs'
import { prepare, remember } from './src/selection.mjs'
export { deactivate } from './main.mjs'

export default async function start(orca) {
  // The status-bar contribution keeps this worker resident. No MCP listener,
  // token or manually installed runtime is required.
  const saved = await orca.host
    .call('storage.get', { key: 'navigation' })
    .catch(() => null)
  try {
    await prepare(fileURLToPath(new URL('./mcp.mjs', import.meta.url)))
    await remember(saved?.value?.binding ? saved.value : {})
  } catch {
    await remember({}).catch(() => {})
    orca.log(
      'Could not initialize the Keel MCP launcher. Check the host profile directory.',
    )
  }
  activate(orca, remember)
}
