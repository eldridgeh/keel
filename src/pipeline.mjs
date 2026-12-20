import { createHash, randomUUID } from 'node:crypto'
import { api, kube, pathFor } from './client.mjs'
import { pinnedChart, helm } from './helm.mjs'
import {
  components,
  clusterInfo,
  checkName,
  discoverMonitoring,
} from './monitor.mjs'
import { planChart, servicePath } from './pipeline-charts.mjs'
import { manifests, rules } from './collector.mjs'
import { verify } from './pipeline-checks.mjs'
import { read } from './telemetry.mjs'

const scope = ['context', 'namespace']
const options = [
  'metricsStore',
  'createNamespace',
  'webhookSecret',
  'disableWebhook',
]
export const fields = {
  metricsStore: {
    type: 'string',
    enum: ['victoriaMetrics', 'prometheus'],
    description:
      'Prefer VictoriaMetrics or reuse a writable Prometheus when VictoriaMetrics is missing. Existing Prometheus must allow remote write.',
  },
  createNamespace: {
    type: 'boolean',
    description: 'Create the target namespace if missing.',
  },
  webhookSecret: {
    type: 'string',
    description:
      'Existing Secret name in the target namespace, key url. Only for a Keel-managed Alertmanager. Omit to preserve its receiver.',
  },
  disableWebhook: {
    type: 'boolean',
    description:
      'Explicitly remove the webhook from a Keel-managed Alertmanager.',
  },
  confirmation: {
    type: 'string',
    description:
      'Confirmation from the reviewed pipeline.preview for precisely these inputs.',
  },
  operationId: {
    type: 'string',
    description:
      'ID returned by pipeline.install in this session. Omit for the most recent operation in this scope.',
  },
}
export const tools = [
  [
    'pipeline.preview',
    'Review a complete monitoring installation or repair. Discovers existing endpoints, renders missing charts and lists cluster-wide permissions, destinations and resources. No cluster changes.',
    scope,
    options,
    false,
  ],
  [
    'pipeline.install',
    'Start only the reviewed monitoring changes, including cluster-wide collection. Repeat preview inputs and confirmation. Poll pipeline.status for completion and ingestion checks.',
    [...scope, 'confirmation'],
    options,
    true,
  ],
  [
    'pipeline.status',
    'Check progress, completed steps, errors and verification of a monitoring install in this server session.',
    scope,
    ['operationId'],
    false,
  ],
  [
    'pipeline.verify',
    'Check a Keel pipeline in this namespace. Distinguish ready components from recent metrics, logs, traces and loaded alert rules.',
    scope,
    ['metricsStore'],
    false,
  ],
]

const marker = 'keel.orca.dev/pipeline'
const manager = 'keel-monitoring'
const resourceKinds = {
  ClusterRole: 'clusterroles',
  ClusterRoleBinding: 'clusterrolebindings',
  ServiceAccount: 'serviceaccounts',
  ConfigMap: 'configmaps',
  Service: 'services',
  Deployment: 'deployments',
  DaemonSet: 'daemonsets',
}
const digest = (value) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex')
const owned = (obj, namespace) => obj?.metadata?.labels?.[marker] === namespace
const pipelinePath = (ns) =>
  '/api/v1/namespaces/' + ns + '/configmaps/keel-pipeline'
const otlp = (ns) => 'http://keel-otel.' + ns + '.svc:4318'

async function find(a, request, path) {
  try {
    return await request(a, path)
  } catch (e) {
    if (e.statusCode !== 404) throw e
  }
}

async function wiring(a, deps, body) {
  const { apiVersion, kind, metadata } = body
  const resource = resourceKinds[kind]
  const namespaced = !kind.startsWith('Cluster')
  if (!resource || (namespaced && metadata.namespace !== a.namespace))
    throw Error('Invalid collection resource ' + kind + '.')
  const collection = pathFor({ apiVersion, resource, namespaced }, a.namespace)
  const path = collection + '/' + metadata.name
  const live = await find(a, deps.request, path)
  if (live && !owned(live, a.namespace)) {
    const owner = live.metadata.labels?.[marker]
    if (!namespaced && owner)
      throw Error(
        'A cluster-wide pipeline already exists in ' +
          owner +
          '. Review it in that namespace.',
      )
    throw Error(
      kind +
        ' ' +
        metadata.name +
        ' already exists outside this pipeline. No changes made.',
    )
  }
  metadata.labels = { ...metadata.labels, [marker]: a.namespace }
  return { body, path, uid: live?.metadata.uid }
}

function validate(a) {
  if (!a.context) throw Error('Choose a Kubernetes context.')
  checkName(a.namespace, 'namespace', 63)
  if (
    a.metricsStore != null &&
    !fields.metricsStore.enum.includes(a.metricsStore)
  )
    throw Error('Choose VictoriaMetrics or Prometheus.')
  if (a.webhookSecret) {
    if (a.disableWebhook)
      throw Error('Choose either a webhook Secret or remove the webhook.')
    if (typeof a.webhookSecret !== 'string' || a.webhookSecret.length > 253)
      throw Error('Provide a webhook Secret name.')
    for (const part of a.webhookSecret.split('.'))
      checkName(part, 'webhook Secret name', 63)
  }
}

async function review(a, deps, progress) {
  const { namespace, context } = a
  const nsPath = '/api/v1/namespaces/' + namespace
  const [info, catalog, ns, record] = await Promise.all([
    deps.info(a),
    deps.discover(a),
    find(a, deps.request, nsPath),
    find(a, deps.request, pipelinePath(namespace)),
  ])
  if (!ns && !a.createNamespace)
    throw Error('Enable namespace creation or choose an existing namespace.')
  if (ns?.metadata.deletionTimestamp)
    throw Error('Choose a namespace that is not terminating.')
  let secretRevision
  if (a.webhookSecret) {
    const secret = await find(
      a,
      (args, path) =>
        deps.request(args, path, {
          headers: {
            Accept:
              'application/json;as=PartialObjectMetadata;g=meta.k8s.io;v=v1',
          },
        }),
      nsPath + '/secrets/' + a.webhookSecret,
    )
    if (!secret)
      throw Error(
        'Create the webhook Secret with a url key in ' +
          namespace +
          ' before setup.',
      )
    secretRevision = secret.metadata.resourceVersion
  }
  if (progress) progress.step = 'Checking charts and destinations'
  const previousStore = owned(record, namespace) && record.data?.metricsStore
  const stored =
    fields.metricsStore.enum.includes(previousStore) && previousStore
  let metricsStore = a.metricsStore || stored || 'victoriaMetrics'
  if (stored && stored !== metricsStore)
    catalog.warnings.push(
      'Changing the metrics destination leaves the previous store and its history in place.',
    )
  const prom = catalog.sources.find((s) => s.id === 'prometheus')
  const vm = catalog.sources.find((s) => s.id === 'victoriaMetrics')
  if (
    !stored &&
    !a.metricsStore &&
    vm?.status === 'missing' &&
    ['ready', 'empty'].includes(prom?.status)
  ) {
    const flags = await deps
      .proxy(a, servicePath(prom.endpoint) + '/api/v1/status/flags')
      .catch(() => null)
    if (String(flags?.data?.['web.enable-remote-write-receiver']) === 'true')
      metricsStore = 'prometheus'
    else
      catalog.warnings.push(
        'Prometheus remote write could not be confirmed. This plan adds VictoriaMetrics.',
      )
  }
  const charts = await Promise.all(
    components
      .filter(
        (c) =>
          c.chart &&
          (!fields.metricsStore.enum.includes(c.id) || c.id === metricsStore),
      )
      .map((c) => planChart(a, c, catalog, info.gitVersion, deps)),
  )
  const endpoints = Object.fromEntries(
    charts
      .filter((c) => c.endpoint && c.data.id !== 'metricsServer')
      .map((c) => [c.data.id, c.endpoint]),
  )
  const am = charts.find((c) => c.data.id === 'alertmanager')
  const webhookSecret = am.webhookSecret || ''
  const notifications =
    am.data.action === 'reuse' && !am.owned
      ? 'Existing Alertmanager routes are unchanged. Check its receivers.'
      : webhookSecret
        ? 'Webhook from Secret ' +
          namespace +
          '/' +
          webhookSecret +
          ', key url. Delivery is not tested.'
        : 'Alerts in Keel only. No external webhook configured.'
  const warnings = [
    ...catalog.warnings,
    ...charts.flatMap((c) => c.warnings),
    'Review each destination before sending cluster data. vmagent gets nodes/proxy, which grants privileged kubelet access including Pod execution. It watches Pods, nodes, Services and EndpointSlices cluster-wide.',
    'The OpenTelemetry agent runs as UID 0 on Linux and reads Pod logs from /var/log/pods. The in-cluster OTLP receiver accepts instrumented spans without authentication.',
  ]
  const resources = charts.flatMap((c) =>
    (c.resources || []).map((r) => ({ ...r, action: c.data.action })),
  )
  if (resources.some((r) => r.storage.length))
    warnings.push(
      'Persistent volumes use the default StorageClass. Check available capacity and provisioning.',
    )
  if (!ns)
    resources.unshift({
      kind: 'Namespace',
      apiVersion: 'v1',
      action: 'create',
      name: namespace,
      namespace: '',
      storage: [],
    })
  const objects = manifests({ namespace, endpoints })
  // Persist only the Service keys needed by verification. Do not infer a new
  // destination on later checks if the originally chosen Service disappears.
  objects.push({
    apiVersion: 'v1',
    kind: 'ConfigMap',
    metadata: { name: 'keel-pipeline', namespace },
    data: {
      metricsStore,
      ...Object.fromEntries(
        Object.entries(endpoints).map(([id, e]) => [id, e.key]),
      ),
    },
  })
  const changes = await Promise.all(objects.map((o) => wiring(a, deps, o)))
  for (const {
    body: { kind, metadata, apiVersion },
    uid,
  } of changes)
    resources.push({
      kind,
      apiVersion,
      action: uid ? 'patch' : 'applyNew',
      namespace: metadata.namespace || '',
      name: metadata.name,
      storage: [],
    })
  const plan = {
    context,
    namespace,
    metricsStore,
    webhookSecret,
    notifications,
    components: charts.map((c) =>
      c.expectedRelease
        ? { ...c.data, revision: c.expectedRelease.revision }
        : c.data,
    ),
    rules,
    otlp: otlp(namespace),
    resources,
    warnings,
  }
  // Avoid transient status text and resource versions in the confirmation.
  // Bind it to the exact cluster, discovered Service UIDs, release revisions,
  // chart inputs, rendered inventory and every generated manifest.
  plan.confirmation = digest([
    info,
    a.config || '',
    a.metricsStore || '',
    secretRevision,
    !!a.createNamespace,
    a.webhookSecret || '',
    !!a.disableWebhook,
    ns?.metadata.uid,
    { ...plan, warnings: undefined },
    changes,
    charts.map((c) => [c.endpoint, c.revision, c.values, c.expectedRelease]),
  ])
  return { plan, charts, changes, createNamespace: !ns, info }
}

async function inspect(a, deps) {
  const record = await find(a, deps.request, pipelinePath(a.namespace))
  if (
    !owned(record, a.namespace) ||
    !fields.metricsStore.enum.includes(record.data?.metricsStore)
  )
    throw Error(
      'No Keel pipeline record in this namespace. Review the monitoring setup.',
    )
  const checks = await verify(a, record.data, deps)
  const metricsStore = record.data.metricsStore
  const warnings =
    a.metricsStore && a.metricsStore !== metricsStore
      ? ['Checking the installed store (' + metricsStore + ').']
      : []
  return {
    context: a.context,
    namespace: a.namespace,
    checks,
    warnings,
    otlp: otlp(a.namespace),
    metricsStore,
  }
}

// Use the same apply manager from the first write onwards. Recheck ownership
// immediately before each change, preserving other managers' fields.
async function reconcile(a, request, { body, path, uid }) {
  const live = await find(a, request, path)
  if (uid !== live?.metadata.uid || (live && !owned(live, a.namespace)))
    throw Error('Resource ownership changed. Review setup again.')
  return request(a, path + '?fieldManager=' + manager, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/apply-patch+yaml' },
    body: live
      ? {
          ...body,
          metadata: {
            ...body.metadata,
            resourceVersion: live.metadata.resourceVersion,
          },
        }
      : body,
  })
}

async function install(a, deps, job) {
  const { plan, charts, changes, createNamespace, info } = await review(
    a,
    deps,
    job,
  )
  if (plan.confirmation !== a.confirmation)
    throw Error(
      'The installation plan changed. Review the current plan before applying.',
    )
  Object.assign(job, {
    warnings: plan.warnings,
    metricsStore: plan.metricsStore,
    otlp: plan.otlp,
    notifications: plan.notifications,
    webhookSecret: plan.webhookSecret,
  })
  // Long-running Helm sequences must not silently follow a retargeted context.
  async function checkContext() {
    if ((await deps.server(a)) !== info.server)
      throw Error(
        'The kubeconfig target changed. Review the cluster before continuing.',
      )
  }
  if (createNamespace) {
    await checkContext()
    job.step = 'Create namespace ' + a.namespace
    await deps.request(a, '/api/v1/namespaces', {
      method: 'POST',
      body: {
        apiVersion: 'v1',
        kind: 'Namespace',
        metadata: { name: a.namespace },
      },
    })
    job.completed.push(job.step)
  }
  for (const { data, chart, values, expectedRelease } of charts) {
    if (data.action === 'reuse') continue
    await checkContext()
    const repair = data.action === 'repair'
    job.step = (repair ? 'Repair ' : 'Install ') + data.name
    await deps.run(
      {
        ...a,
        op: repair ? 'monitor.upgrade' : 'monitor.install',
        release: data.release,
        values,
        expectedRelease,
        createNamespace: false,
      },
      chart,
      info.gitVersion,
    )
    job.completed.push(job.step)
  }
  for (const change of changes) {
    job.step = 'Apply ' + change.body.kind + ' ' + change.body.metadata.name
    await checkContext()
    await reconcile(a, deps.request, change)
    job.completed.push(job.step)
  }
  job.installed = true
  job.step = 'Verify workloads and ingestion'
  job.checks = (await inspect(a, deps)).checks
  job.step = 'Changes applied'
}

// The host limits each request. Keep work in this worker or MCP session and
// let callers recover progress by context and namespace if the dialog closes.
const jobs = new Map()
const activeContexts = new Map()
export async function pipeline(a, overrides) {
  validate(a)
  const deps = {
    proxy: read,
    server: async (args) => (await kube(args)).getCurrentCluster().server,
    request: api,
    info: clusterInfo,
    discover: discoverMonitoring,
    run: pinnedChart,
    getValues: helm,
    ...overrides,
  }
  const key = JSON.stringify([a.config || '', a.context, a.namespace])
  const last = jobs.get(key)
  switch (a.op) {
    case 'pipeline.status':
      if (a.operationId && a.operationId !== last?.operationId)
        throw Error(
          'This operation is unavailable in this session. Verify the pipeline before retrying.',
        )
      return last ? structuredClone(last) : null
    case 'pipeline.preview':
      return (await review(a, deps)).plan
    case 'pipeline.verify':
      return inspect(a, deps)
    case 'pipeline.install': {
      if (!/^[0-9a-f]{64}$/.test(a.confirmation || ''))
        throw Error('Review the monitoring plan first.')
      const contextKey = JSON.stringify([a.config || '', a.context])
      const active = activeContexts.get(contextKey)
      if (active)
        throw Error(
          'Setup is already running in ' + active + '. Check pipeline status.',
        )
      const job = {
        operationId: randomUUID(),
        done: false,
        installed: false,
        context: a.context,
        namespace: a.namespace,
        metricsStore: a.metricsStore || '',
        createNamespace: !!a.createNamespace,
        disableWebhook: !!a.disableWebhook,
        webhookSecret: a.webhookSecret || '',
        step: 'Recheck discovery and ownership',
        completed: [],
        checks: [],
        warnings: [],
      }
      jobs.set(key, job)
      activeContexts.set(contextKey, a.namespace)
      install(a, deps, job)
        .catch((e) => {
          job.warnings.unshift(
            job.step + ' · ' + String(e.message).slice(0, 700),
          )
          job.step = job.installed
            ? 'Verification incomplete'
            : 'Stopped. Review again to resume.'
        })
        .finally(() => {
          job.done = true
          activeContexts.delete(contextKey)
          setTimeout(
            () => {
              if (jobs.get(key) === job) jobs.delete(key)
            },
            30 * 60 * 1000,
          ).unref()
        })
      return structuredClone(job)
    }
    default:
      throw Error('Unknown pipeline operation.')
  }
}
