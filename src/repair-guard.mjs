// Native Helm post-renderer for automatic repairs. Helm has selected its base
// revision but has not yet reserved the next one. Check the live release here,
// then pass the manifests through unchanged. Concurrent upgrades after this
// check compete for the same new release revision in Helm storage.
import { execFile } from 'node:child_process'
import { isDeepStrictEqual, promisify } from 'node:util'

async function guard() {
  const { program, context, namespace, release, chart, expected } = JSON.parse(
    process.env.KEEL_REPAIR,
  )
  delete process.env.KEEL_REPAIR
  async function read(args) {
    const { stdout } = await promisify(execFile)(
      program,
      [...args, '--kube-context', context, '-n', namespace, '-o', 'json'],
      { timeout: 20000, windowsHide: true },
    )
    return JSON.parse(stdout)
  }

  const values = await read(['get', 'values', release])
  if (!isDeepStrictEqual(values, expected.values)) return false
  const records = await read(['list', '--all', '--filter', '^' + release + '$'])
  const live = records[0]
  return (
    records.length === 1 &&
    live.name === release &&
    live.namespace === namespace &&
    live.chart === chart &&
    Number(live.revision) === expected.revision &&
    live.status === expected.status &&
    live.updated === expected.updated
  )
}

// Avoid emitting release configuration, credentials or raw CLI diagnostics.
try {
  if (await guard()) process.stdin.pipe(process.stdout)
  else {
    console.error('Helm release changed. Review monitoring setup again.')
    process.exitCode = 1
  }
} catch {
  console.error('Cannot verify Helm release. Review monitoring setup again.')
  process.exitCode = 1
}
