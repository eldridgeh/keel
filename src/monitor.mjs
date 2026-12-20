import { createHash } from 'node:crypto'
import { parseAllDocuments } from 'yaml'
import { api, kube } from './client.mjs'
import { telemetry } from './telemetry.mjs'
import { monitorReleases, pinnedChart } from './helm.mjs'

// Chart versions, archive URLs and digests come from these repositories'
// index.yaml files. Keep the version and digest together when updating.
const upstream = {
  k8s: [
    'https://kubernetes-sigs.github.io/metrics-server/',
    'kubernetes-sigs/metrics-server',
  ],
  prom: [
    'https://prometheus-community.github.io/helm-charts/',
    'prometheus-community/helm-charts',
  ],
  vm: [
    'https://victoriametrics.github.io/helm-charts/',
    'VictoriaMetrics/helm-charts',
  ],
}
function chart(repo, chart, version, sha256) {
  const [index, owner] = upstream[repo]
  const tag =
    (repo === 'k8s' ? 'metrics-server-helm-chart' : chart) + '-' + version
  const source =
    'https://github.com/' +
    owner +
    '/releases/download/' +
    tag +
    '/' +
    chart +
    '-' +
    version +
    '.tgz'
  return {
    chart,
    version,
    release: chart,
    sha256,
    index: index + 'index.yaml',
    source,
  }
}
export const components = [
  {
    id: 'metricsServer',
    name: 'Metrics Server',
    description:
      'Current pod and node resource usage for Kubernetes and autoscaling. Registers the cluster-wide metrics API.',
    ...chart(
      'k8s',
      'metrics-server',
      '3.14.0',
      'c2ca1185c01e6e7f53dd1b7d131f0c9b3fa50e003ed068b784563a1b5a3422a1',
    ),
  },
  {
    id: 'nodeExporter',
    name: 'Node Exporter',
    description:
      'Per-node operating system metrics. Runs a DaemonSet with host mounts and requires a scraper.',
    ...chart(
      'prom',
      'prometheus-node-exporter',
      '6.0.1',
      'f38ac407defe345a25cb3174af17673c09e0f00a52d2bdf4394b4483d0645662',
    ),
  },
  {
    id: 'kubeStateMetrics',
    name: 'kube-state-metrics',
    description:
      'Exposes Kubernetes object state to a metrics scraper. Reads resources across the cluster.',
    ...chart(
      'prom',
      'kube-state-metrics',
      '9.2.0',
      'd20822510b6199301adee2687163e22e7e81f68b845289ccb11f66a296e43a78',
    ),
  },
  {
    id: 'kubelet',
    name: 'Kubelet',
    description:
      'Node agent built into Kubernetes. Keel reads existing node endpoints.',
  },
  {
    id: 'prometheus',
    name: 'Prometheus',
    description:
      'Scrapes metrics and stores time series. Keel installs the server separately from exporters and Alertmanager.',
    exclusions: [
      'alertmanager',
      'kube-state-metrics',
      'prometheus-node-exporter',
      'prometheus-pushgateway',
    ],
    ...chart(
      'prom',
      'prometheus',
      '31.3.1',
      '4de944ff7a9db1590fbc7558e0fd453d479b660e3f7a2ce7badff63aea19d8ec',
    ),
  },
  {
    id: 'victoriaMetrics',
    name: 'VictoriaMetrics',
    description:
      'Single-node time series storage. Send metrics with remote write or configure scraping in the chart values.',
    ...chart(
      'vm',
      'victoria-metrics-single',
      '0.53.0',
      'c45a0756bf0e263e72f1f8edb8bc07792ae7c1d68ffbe862443c96e00c4b494c',
    ),
  },
  {
    id: 'victoriaLogs',
    name: 'VictoriaLogs',
    description:
      'Single-node log storage. Point your log collector at its ingestion endpoint.',
    ...chart(
      'vm',
      'victoria-logs-single',
      '0.13.15',
      '34e7f0a2ea03bc5c7669d2ea53707050f83ae9192619b744431dd255e431d4d3',
    ),
  },
  {
    id: 'victoriaTraces',
    name: 'VictoriaTraces',
    description:
      'Single-node trace storage. Applications or a collector must send spans to the receiver.',
    ...chart(
      'vm',
      'victoria-traces-single',
      '0.1.13',
      '8259cbc1e2f106d309f848d65384860a8798fa22a2c26f48b44095a28aa0f3a5',
    ),
  },
  {
    id: 'alertmanager',
    name: 'Alertmanager',
    description:
      'Groups and routes alerts. Configure receivers and connect a rule evaluator for notifications.',
    ...chart(
      'prom',
      'alertmanager',
      '2.6.0',
      '24e0fa7bddcc999913277b22c84d40e209d6b97baaeaca638f9f772c80a4d8a2',
    ),
  },
]
export const fields = {
  component: {
    type: 'string',
    enum: components.filter((c) => c.chart).map((c) => c.id),
    description: 'Missing component ID from the monitoring catalog.',
  },
  values: {
    type: 'string',
    description:
      'Optional YAML chart values. Use existing Secret references for credentials.',
  },
  createNamespace: {
    type: 'boolean',
    description:
      'Allow Helm to create the target namespace if missing. Defaults to false.',
  },
  confirmation: {
    type: 'string',
    description:
      'Exact confirmation returned by the matching monitor.preview after user review.',
  },
}
const target = ['context', 'namespace', 'component', 'release']
const options = ['values', 'createNamespace']
export const tools = [
  [
    'monitor.catalog',
    'Discover existing monitoring services and list optional, pinned upstream Helm charts.',
    ['context'],
    [],
    false,
  ],
  [
    'monitor.preview',
    'Render the selected upstream chart locally for review. Returns resource names and a confirmation tied to this exact request.',
    target,
    options,
    false,
  ],
  [
    'monitor.install',
    'Install one missing monitoring component after explicit approval. Repeat the preview inputs and include its confirmation.',
    [...target, 'confirmation'],
    options,
    true,
  ],
]

export function inventory(yaml) {
  const resources = []
  for (const doc of parseAllDocuments(yaml)) {
    if (doc.errors.length)
      throw Error('Unable to read Helm’s rendered manifest.')
    const obj = doc.toJS()
    if (!obj) continue
    const { kind, metadata, spec } = obj
    if (!kind || !metadata?.name)
      throw Error('Helm returned a resource without a kind or name.')
    const claims =
      kind === 'PersistentVolumeClaim'
        ? [obj]
        : spec?.volumeClaimTemplates || []
    const storage = claims
      .map((c) => c.spec?.resources?.requests?.storage)
      .filter(Boolean)
    resources.push({
      kind,
      apiVersion: obj.apiVersion,
      name: metadata.name,
      namespace: metadata.namespace || '',
      storage,
    })
  }
  if (!resources.length)
    throw Error('These values render no Kubernetes resources.')
  return resources
}
export async function clusterInfo(a) {
  const kc = await kube(a)
  const { gitVersion } = await api(a, '/version')
  return { server: kc.getCurrentCluster().server, gitVersion }
}
export function checkName(value, label, max) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.length > max ||
    !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(value)
  )
    throw Error(
      'Choose a valid ' +
        label +
        ' using lowercase letters, numbers and internal hyphens.',
    )
}

// Workloads can exist before a Service is available, or with a Service
// deliberately disabled. Match chart names before less-specific aliases so
// prometheus-node-exporter does not hide a missing Prometheus server.
function componentId(value) {
  if (!value) return
  const name = value.replace(/-\d+\.\d+\.\d+.*$/, '')
  if (/(^|-)metrics-server$/.test(name)) return 'metricsServer'
  if (/(^|-)node-?exporter$/.test(name)) return 'nodeExporter'
  if (/(^|-)kube-state-metrics$/.test(name)) return 'kubeStateMetrics'
  if (/(^|-)(vm)?alertmanager(?:-|$)/.test(name)) return 'alertmanager'
  if (/(^|-)(victoria-?metrics|vm-?single|vmselect)(-|$)/.test(name))
    return 'victoriaMetrics'
  if (/(^|-)(victoria-?logs|vl-?single|vlselect)(-|$)/.test(name))
    return 'victoriaLogs'
  if (/(^|-)(victoria-?traces|vt-?single|vtselect)(-|$)/.test(name))
    return 'victoriaTraces'
  if (/(^|-)prometheus(-server|-stack)?$/.test(name)) return 'prometheus'
}

async function records(a, read, kind, path) {
  // No Helm download on catalog open. Request metadata only, with no
  // fallback to full Secret bodies. Check actual chart IDs during review.
  const query = new URLSearchParams({ limit: '500' })
  if (kind === 'Helm release') query.set('labelSelector', 'owner=helm')
  const signal = AbortSignal.timeout(15000)
  const matches = new Map()
  for (;;) {
    const page = await read(a, path + '?' + query, {
      signal,
      headers: {
        Accept:
          'application/json;as=PartialObjectMetadataList;g=meta.k8s.io;v=v1',
      },
    })
    if (!Array.isArray(page?.items)) throw Error('Expected a metadata list.')
    for (const { metadata: m } of page.items) {
      const labels = m.labels || {}
      const release = kind === 'Helm release'
      const name = release ? labels.name : m.name
      const id = [
        labels['helm.sh/chart'],
        labels['app.kubernetes.io/name'],
        labels.app,
        name,
      ]
        .map(componentId)
        .find(Boolean)
      if (!id || !name || (release && labels.status === 'uninstalled')) continue
      if (release && labels.status === 'superseded') continue
      matches.set(id, kind + ' ' + m.namespace + '/' + name)
    }
    if (!page.metadata?.continue) return matches
    query.set('continue', page.metadata.continue)
  }
}

export async function discoverMonitoring(
  a,
  { query = telemetry, read = api, list = monitorReleases } = {},
) {
  const scope = { config: a.config, context: a.context, namespace: '' }
  const catalog = a.op === 'monitor.catalog'
  const paths = [
    ['Deployment', '/apis/apps/v1/deployments'],
    ['DaemonSet', '/apis/apps/v1/daemonsets'],
    ['StatefulSet', '/apis/apps/v1/statefulsets'],
  ]
  if (catalog) paths.push(['Helm release', '/api/v1/secrets'])
  const [data, results, releases] = await Promise.all([
    query({ ...scope, op: 'telemetry.discover' }),
    Promise.allSettled(
      paths.map(([kind, path]) => records(scope, read, kind, path)),
    ),
    catalog ? [] : list(scope),
  ])
  const warnings = [...(data.warnings || [])]
  const found = new Map()
  const gaps = []
  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      for (const [id, record] of result.value) found.set(id, record)
    } else {
      gaps.push(
        'Could not list ' +
          paths[i][0] +
          ' metadata · ' +
          String(result.reason.message).slice(0, 250),
      )
    }
  }
  warnings.push(...gaps)
  for (const release of releases) {
    const id = componentId(release.chart) || componentId(release.name)
    if (id)
      found.set(
        id,
        'Helm release ' +
          release.namespace +
          '/' +
          release.name +
          ' (' +
          release.status +
          ')',
      )
  }
  const sources = data.sources.map((s) => {
    if (s.status !== 'missing') return s
    if (found.has(s.id))
      return {
        ...s,
        status: 'installed',
        detail:
          found.get(s.id) +
          ' detected without a matching Service. Inspect the existing installation before adding another.',
      }
    if (gaps.length) return { ...s, status: 'error', detail: gaps.join(' ') }
    return s
  })
  return { ...data, sources, warnings, releases }
}

export async function monitor(
  a,
  {
    discover = () => discoverMonitoring(a),
    info = clusterInfo,
    run = pinnedChart,
  } = {},
) {
  if (!a.context) throw Error('Choose a cluster context.')
  if (!tools.some(([op]) => op === a.op))
    throw Error('Unknown monitoring operation.')
  const catalog = a.op === 'monitor.catalog'
  const install = a.op === 'monitor.install'
  const selected = components.find((c) => c.id === a.component)
  if (!catalog) {
    if (!selected?.chart)
      throw Error('Choose a monitoring chart from the catalog.')
    checkName(a.namespace, 'namespace', 63)
    checkName(a.release, 'release name', 53)
    if (a.values != null && typeof a.values !== 'string')
      throw Error('Provide chart values as YAML text.')
    if (install && !a.confirmation)
      throw Error('Review the proposed installation first.')
  }
  // A namespace filter could hide an existing installation in kube-system.
  const {
    sources,
    warnings = [],
    releases = [],
  } = await discover({
    op: 'telemetry.discover',
    config: a.config,
    context: a.context,
    namespace: '',
  })
  const rows = components.map((c) => {
    const found = sources.find((s) => s.id === c.id)
    return {
      ...c,
      status: found?.status || 'error',
      endpoint: found?.endpoint || '',
      detail: found?.detail || '',
    }
  })
  if (catalog) return { components: rows, warnings }
  if (rows.find((c) => c.id === selected.id).status !== 'missing')
    throw Error(
      'Discovery could not confirm that ' +
        selected.name +
        ' is missing. Refresh monitoring setup.',
    )
  if (releases.some((r) => r.namespace === a.namespace && r.name === a.release))
    throw Error('This release name is already in use. Inspect it under Helm.')
  const { server, gitVersion } = await info(a)
  const { component, release, context, namespace } = a
  const { chart, name, version, sha256 } = selected
  const plan = {
    component,
    name,
    chart,
    version,
    sha256,
    release,
    context,
    namespace,
    createNamespace: a.createNamespace === true,
  }
  const confirmation = createHash('sha256')
    .update(
      JSON.stringify([
        plan,
        server,
        gitVersion,
        a.config || '',
        a.values || '',
      ]),
    )
    .digest('hex')
  if (install) {
    if (a.confirmation !== confirmation)
      throw Error(
        'Installation details changed. Review the updated chart first.',
      )
    await run(a, selected, gitVersion)
    return { ...plan, installed: true }
  }
  const resources = inventory(await run(a, selected, gitVersion))
  return { ...plan, resources, confirmation }
}
