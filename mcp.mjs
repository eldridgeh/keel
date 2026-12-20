import Ajv from 'ajv'
import { feature, featureTools } from './src/features.mjs'
const ajv = new Ajv({ strict: false, ownProperties: true })
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'
import { cluster, closeStreams } from './src/cluster.mjs'
import { ops, cleanup } from './src/ops.mjs'
import { cleanupHelm } from './src/helm.mjs'
import { selection, publicSelection } from './src/selection.mjs'
import { withBinding, verifyBinding } from './src/client.mjs'

const server = new Server(
  { name: 'keel-kubernetes', version: '1.2.0' },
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
  fieldSelector: string,
  pageSize: { type: 'integer', minimum: 1, maximum: 500 },
  continueToken: {
    type: 'string',
    description:
      'Opaque token from the previous page with the same filters and page size.',
  },
  podName: string,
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
  remote: { type: 'integer', minimum: 1, maximum: 65535 },
  local: { type: 'integer', minimum: 0, maximum: 65535 },
  key: string,
  version: string,
  chart: string,
  values: { type: 'string', description: 'Helm values in YAML.' },
  repo: string,
  url: string,
}
const scope = ['context', 'namespace']
const named = [...scope, 'kind', 'name']
const tools = [
  [
    'selection',
    'Read the current Keel view, focused pod, container or incident, and the underlying resource UID. Rebind this session after a cluster change. Check the returned context and focus before writes.',
  ],
  ['contexts', 'List contexts in the kubeconfig loaded by Keel.'],
  ['resources', 'Discover API resource kinds, including CRDs.', ['context']],
  ['namespaces', 'List namespaces in the specified context.', ['context']],
  [
    'list',
    'List resources. Pass pageSize to return items, resourceVersion and continueToken. Reuse the token with identical filters until empty.',
    [...scope, 'kind'],
    ['selector', 'fieldSelector', 'pageSize', 'continueToken'],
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
  ['metrics', 'Read pod metrics.', scope, ['selector', 'podName']],
  ['nodeMetrics', 'Read node metrics.', ['context']],
  [
    'logs',
    'Fetch recent or previous logs for a pod.',
    [...scope, 'name'],
    ['container', 'previous', 'tail', 'uid'],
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
  ['scale', 'Set the replica count.', [...named, 'replicas'], ['uid'], true],
  ['restart', 'Restart a rollout.', named, ['uid'], true],
  [
    'rollback',
    'Restore the specified Deployment revision.',
    [...scope, 'name', 'revision'],
    ['uid'],
    true,
  ],
  [
    'runJob',
    'Run a CronJob now using the specified Job name.',
    [...scope, 'name', 'jobName'],
    ['uid'],
    true,
  ],
  ['delete', 'Delete the named Kubernetes resource.', named, ['uid'], true],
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

  [
    'ops.forward',
    'Open a loopback TCP port forward on the Orca host for this MCP session. Returns the local port.',
    [...named, 'remote'],
    ['local'],
    true,
  ],
  ['ops.forwards', 'List the port forwards owned by this MCP session.'],
  [
    'ops.stop',
    'Stop a port forward by key from keel_forwards.',
    ['key'],
    [],
    true,
  ],
  [
    'ops.install',
    'Install a Helm chart in an existing namespace.',
    [...scope, 'release', 'chart'],
    ['version', 'values'],
    true,
  ],
  [
    'ops.upgrade',
    'Upgrade a Helm release. Reuses existing values if values are omitted.',
    [...scope, 'release', 'chart'],
    ['version', 'values'],
    true,
  ],
  [
    'ops.uninstall',
    'Uninstall a Helm release.',
    [...scope, 'release'],
    [],
    true,
  ],
  [
    'ops.rollback',
    'Roll back a Helm release to an earlier revision.',
    [...scope, 'release', 'revision'],
    [],
    true,
  ],
  ['ops.repos', 'List Helm chart repositories on the Orca host.'],
  [
    'ops.repoAdd',
    'Add a Helm chart repository on the Orca host.',
    ['repo', 'url'],
    [],
    true,
  ],
  [
    'ops.repoRemove',
    'Remove a Helm chart repository from the Orca host.',
    ['repo'],
    [],
    true,
  ],
  ['ops.repoUpdate', 'Update the local Helm repository index.', [], [], true],
  ...featureTools,
].map(
  ([
    op,
    description,
    required = [],
    optional = [],
    write = false,
    extra = {},
  ]) => {
    const name =
      'keel_' +
      op
        .replace(/^ops\.(install|upgrade|uninstall|rollback)$/, 'helm_$1')
        .replace(/^ops\./, '')
        .replaceAll('.', '_')
        .replace(/[A-Z]/g, (c) => '_' + c.toLowerCase())
    const properties = Object.fromEntries(
      [...required, ...optional].map((k) => {
        const schema = extra[k] ?? fields[k]
        if (!schema || ['op', 'config', '__proto__'].includes(k))
          throw Error('Invalid schema for ' + op + '.' + k)
        return [k, schema]
      }),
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
  },
)
if (new Set(tools.map((t) => t.tool.name)).size !== tools.length)
  throw Error('Duplicate MCP tool name.')
const bindingKey = (s) =>
  s.stamp && s.context ? JSON.stringify([s.profile, s.context, s.stamp]) : null
let pinned = bindingKey(await selection().catch(() => ({})))
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((t) => t.tool),
}))
server.setRequestHandler(
  CallToolRequestSchema,
  async ({ params }, { signal }) => {
    try {
      const spec = tools.find((s) => s.tool.name === params.name)
      if (!spec) throw Error('Unknown Keel tool.')
      const {
        op,
        tool: { inputSchema },
      } = spec
      const args = params.arguments || {}
      // Validate the declared schemas, including nested form data and matchers.
      // Compile lazily so startup is independent of the number of tools.
      const valid = (spec.validate ??= ajv.compile(inputSchema))
      if (!valid(args))
        throw Error('Invalid arguments. ' + ajv.errorsText(valid.errors))
      for (const key of inputSchema.required) {
        if (
          typeof args[key] === 'string' &&
          !args[key].trim() &&
          key !== 'namespace'
        )
          throw Error('Provide ' + key + '.')
      }
      const s = await selection()
      const target = bindingKey(s)
      if (!target)
        throw Error(
          'Open Keel and select a working kubeconfig on this host first.',
        )
      if (op === 'selection') pinned = target
      if (!pinned) pinned = target
      if (pinned !== target)
        throw Error(
          'Keel changed clusters or kubeconfigs. Read keel_selection and verify the target before continuing.',
        )
      const a = { ...args, op, config: s.config }
      if (op === 'fleet.drain') a.signal = signal
      if (op === 'rollback') a.kind = 'deployments.apps'
      if (op === 'runJob') a.kind = 'cronjobs.batch'
      if (
        ['delete', 'scale', 'restart', 'rollback', 'runJob'].includes(op) &&
        s.uid &&
        s.context === a.context &&
        s.kind === a.kind &&
        s.name === a.name &&
        s.ns === a.namespace
      )
        a.uid ||= s.uid
      if (args.continueToken && !args.pageSize)
        throw Error('Provide the same pageSize as the first request.')
      const value = await withBinding(s.stamp, async () => {
        await verifyBinding(s.config)
        return op === 'selection'
          ? publicSelection(s)
          : op.startsWith('ops.')
            ? ops(a)
            : op.includes('.')
              ? feature(a)
              : cluster(a)
      })
      return {
        content: [
          {
            type: 'text',
            text:
              typeof value === 'string' ? value : JSON.stringify(value ?? null),
          },
        ],
      }
    } catch (e) {
      return {
        isError: true,
        content: [
          { type: 'text', text: String(e.message || e).slice(0, 4096) },
        ],
      }
    }
  },
)
server.onclose = () => {
  closeStreams()
  cleanup()
  cleanupHelm()
}
await server.connect(new StdioServerTransport())
