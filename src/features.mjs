// The panel and MCP server deliberately use the same implementations. Each
// namespace owns its tool definitions so identically named fields can have
// different schemas in different tools.
import * as fleet from './fleet.mjs'
import * as topology from './topology.mjs'
import * as objects from './objects.mjs'
import * as access from './access.mjs'
import * as telemetry from './telemetry.mjs'
import * as monitor from './monitor.mjs'
import * as pipeline from './pipeline.mjs'

const modules = { fleet, topology, objects, access, telemetry, monitor, pipeline }
export const featureTools = []
const dispatch = new Map()
for (const [prefix, module] of Object.entries(modules)) {
  for (const [op, description, required, optional, write] of module.tools) {
    if (!op.startsWith(prefix + '.') || dispatch.has(op))
      throw Error('Invalid feature operation ' + op)
    dispatch.set(op, module[prefix])
    featureTools.push([
      op,
      description,
      required,
      optional,
      write,
      module.fields,
    ])
  }
}
export function feature(a) {
  const handler = dispatch.get(a.op)
  if (!handler) throw Error('Unknown Keel operation.')
  return handler(a)
}
