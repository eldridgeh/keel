import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { cluster, closeStreams } from './src/cluster.mjs'
import { ops, cleanup } from './src/ops.mjs'
import { cleanupHelm } from './src/helm.mjs'
import { selection } from './src/selection.mjs'

const server = new Server(
  { name: 'keel-kubernetes', version: '1.0.0' },
  { capabilities: { tools: {} } },
)
const string = { type: 'string' }
const fields = {
  context: {
    type: 'string',
    description:
      'Exact context name in the kubeconfig currently loaded in Keel.',
  },
  namespace: {
    type: 'string',
    description:
      'Namespace. Use an empty string for a cluster-scoped resource or to list across namespaces.',
  },
  kind: {
    type: 'string',
    description:
      'API resource from keel_resources, e.g. deployments.apps or pods.',
  },
  name: string,
  selector: string,
  uid: string,
  container: string,
  previous: { type: 'boolean' },
  tail: { type: 'integer', minimum: 0 },
  replicas: { type: 'integer', minimum: 0 },
  revision: { type: 'integer', minimum: 1 },
  jobName: string,
  yaml: string,
  argv: { type: 'array', items: string, minItems: 1 },
  release: string,
}
const scope = ['context', 'namespace']
const named = [...scope, 'kind', 'name']
const tools = [
  [
    'selection',
    'Read the current Keel panel selection, including context and UID, without credentials.',
  ],
  ['contexts', 'List contexts in the kubeconfig loaded by Keel.'],
  ['resources', 'Discover API resource kinds, including CRDs.', ['context']],
  ['namespaces', 'List namespaces in the specified context.', ['context']],
  [
    'list',
    'List resources, optionally filtered by a Kubernetes label selector.',
    [...scope, 'kind'],
    ['selector'],
  ],
  ['get', 'Get one current Kubernetes object.', named],
  ['yaml', 'Read the live YAML manifest.', named],
  ['describe', 'Summarize the resource and its events.', named],
  [
    'events',
    'Read recent Kubernetes events. Optionally select one object by UID.',
    scope,
    ['uid'],
  ],
  ['metrics', 'Read pod metrics.', scope, ['selector']],
  ['nodeMetrics', 'Read node metrics.', ['context']],
  [
    'logs',
    'Fetch recent or previous logs for a pod.',
    [...scope, 'name'],
    ['container', 'previous', 'tail'],
  ],
  [
    'revisions',
    'Show retained ReplicaSet revisions of a Deployment.',
    [...scope, 'name'],
  ],
  ['diff', 'Preview a manifest using server-side dry-run.', [...scope, 'yaml']],
  [
    'apply',
    'Apply a YAML manifest to the specified context.',
    [...scope, 'yaml'],
    [],
    true,
  ],
  ['scale', 'Set the replica count.', [...named, 'replicas'], [], true],
  ['restart', 'Restart a rollout.', named, [], true],
  [
    'rollback',
    'Restore the specified Deployment revision.',
    [...scope, 'name', 'revision'],
    [],
    true,
  ],
  [
    'runJob',
    'Run a CronJob now using the specified Job name.',
    [...scope, 'name', 'jobName'],
    [],
    true,
  ],
  ['delete', 'Delete the named Kubernetes resource.', named, [], true],
  [
    'ops.exec',
    'Execute a command and arguments in a pod container.',
    [...scope, 'name', 'container', 'argv'],
    [],
    true,
  ],
  [
    'ops.releases',
    'List Helm releases. Downloads verified Helm on first use.',
    scope,
  ],
  ['ops.history', 'Read a Helm release history.', [...scope, 'release']],
  ['ops.values', 'Read user-defined Helm values.', [...scope, 'release']],
].map(([op, description, required = [], optional = [], write = false]) => {
  const name =
    'keel_' +
    op.replace('ops.', '').replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())
  const properties = Object.fromEntries(
    [...required, ...optional].map((k) => [k, fields[k]]),
  )
  return {
    op,
    tool: {
      name,
      description,
      inputSchema: {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      },
      annotations: { readOnlyHint: !write },
    },
  }
})
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((t) => t.tool),
}))
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  try {
    const spec = tools.find((s) => s.tool.name === params.name)
    if (!spec) throw Error('Unknown Keel tool.')
    const {
      op,
      tool: { inputSchema },
    } = spec
    const args = params.arguments || {}
    for (const key of inputSchema.required)
      if (
        args[key] == null ||
        (!args[key] && key !== 'namespace' && key !== 'replicas')
      )
        throw Error('Provide ' + key + '.')
    const {
      config = '',
      context,
      namespace,
      ns,
      kind,
      name,
      uid,
    } = await selection()
    const a = { op, config }
    if (op === 'rollback') a.kind = 'deployments.apps'
    for (const [key, type] of Object.entries(inputSchema.properties)) {
      if (!(key in args)) continue
      const value = args[key]
      if (
        type.type === 'integer'
          ? !Number.isInteger(value) || value < type.minimum
          : type.type === 'array'
            ? !Array.isArray(value) ||
              !value.every((v) => typeof v === 'string')
            : typeof value !== type.type
      )
        throw Error('Invalid ' + key + '.')
      a[key] = value
    }
    const value =
      op === 'selection'
        ? { context, namespace: ns || namespace, kind, name, uid }
        : op.startsWith('ops.')
          ? await ops(a)
          : await cluster(a)
    return {
      content: [
        {
          type: 'text',
          text: typeof value === 'string' ? value : JSON.stringify(value),
        },
      ],
    }
  } catch (e) {
    return {
      isError: true,
      content: [{ type: 'text', text: String(e.message || e).slice(0, 4096) }],
    }
  }
})
server.onclose = () => {
  closeStreams()
  cleanup()
  cleanupHelm()
}
await server.connect(new StdioServerTransport())
