// Only charts installed by this workflow carry our marker in their release
// values. An existing Service is a possible destination, never authority to
// change a release. Read driver values locally and never include them in a plan.
import { isDeepStrictEqual } from 'node:util'
import { parse, parseAllDocuments, stringify } from 'yaml'
import { inventory } from './monitor.mjs'

function chartValues(chart, namespace, webhookSecret) {
  const values = { keelPipeline: { namespace, component: chart.id } }
  if (chart.id === 'kubeStateMetrics')
    values.collectorsExclude = ['secrets', 'configmaps']
  if (chart.id === 'prometheus') {
    // vmagent owns service discovery. Leave the Prometheus self-scrape in
    // place, but don't collect the same Kubernetes series a second time.
    for (const key of chart.exclusions) values[key] = { enabled: false }
    values.server = { extraArgs: { 'web.enable-remote-write-receiver': null } }
    values.scrapeConfigs = Object.fromEntries(
      [
        'kubernetes-api-servers',
        'kubernetes-nodes',
        'kubernetes-nodes-cadvisor',
        'kubernetes-service-endpoints',
        'kubernetes-service-endpoints-slow',
        'prometheus-pushgateway',
        'kubernetes-services',
        'kubernetes-pods',
        'kubernetes-pods-slow',
      ].map((job) => [job, { enabled: false }]),
    )
  }
  if (chart.id === 'alertmanager' && webhookSecret) {
    const mountPath = '/etc/keel-webhook'
    values.keelPipeline.webhookSecret = webhookSecret
    values.extraVolumes = [
      {
        name: 'webhook',
        secret: {
          secretName: webhookSecret,
          items: [{ key: 'url', path: 'url' }],
        },
      },
    ]
    values.extraVolumeMounts = [{ name: 'webhook', mountPath, readOnly: true }]
    values.config = {
      receivers: [
        {
          name: 'keel',
          webhook_configs: [
            { url_file: mountPath + '/url', send_resolved: true },
          ],
        },
      ],
      route: { receiver: 'keel', group_by: ['alertname', 'namespace'] },
    }
  }
  return values
}

// A proxy path must be derived from a Service identifier, even when checking
// the endpoints recorded in a previously applied ConfigMap.
export function servicePath(key, proxy = true) {
  const match = /^([a-z0-9-]+)\/([a-z0-9-]+):(\d+)$/.exec(key || '')
  if (!match || +match[3] < 1 || +match[3] > 65535)
    throw Error('Expected a discovered namespace/service:port.')
  return (
    '/api/v1/namespaces/' +
    match[1] +
    '/services/' +
    match[2] +
    (proxy ? ':' + match[3] + '/proxy' : '')
  )
}

function destination(service, id, key) {
  const { namespace, name, uid } = service.metadata
  const { spec } = service
  const p = spec.ports.find(
    (p) => !key || key === namespace + '/' + name + ':' + p.port,
  )
  if (
    !p ||
    spec.type === 'ExternalName' ||
    !Object.keys(spec.selector ?? {}).length
  )
    throw Error(
      name +
        ' needs a cluster Service with a Pod selector and a matching port.',
    )
  const port = p.port
  if (
    id !== 'metricsServer' &&
    (port === 443 || /^https(?:-|$)/.test(p.name) || p.appProtocol === 'https')
  )
    throw Error(
      name +
        ' requires TLS. Automatic collection needs an internal HTTP endpoint.',
    )
  if (
    [8481, 9471, 10471].includes(port) ||
    [8481, 9471, 10471].includes(Number(p.targetPort)) ||
    /(?:vm|vl|vt)select/.test(name)
  )
    throw Error(
      name +
        ' is a query endpoint. Automatic setup requires a writable single-node store.',
    )
  return {
    namespace,
    name,
    port,
    portName: p.name || '',
    uid,
    key: namespace + '/' + name + ':' + port,
    url: 'http://' + name + '.' + namespace + '.svc:' + port,
  }
}

export async function planChart(
  a,
  chart,
  catalog,
  version,
  { run, getValues, request, proxy },
) {
  const { namespace } = a
  const { id, name } = chart
  const source = catalog.sources.find((s) => s.id === id)
  const release = 'keel-' + chart.chart
  const current = catalog.releases.find(
    (r) => r.namespace === namespace && r.name === release,
  )
  const warnings = []
  let owned = false
  let previous
  if (current?.chart === chart.chart + '-' + chart.version) {
    const raw = await getValues({ ...a, op: 'ops.values', release })
    try {
      previous = parse(raw)
    } catch {
      throw Error('Cannot verify Helm ownership for ' + release + '.')
    }
    owned =
      previous?.keelPipeline?.namespace === namespace &&
      previous.keelPipeline.component === id
  }
  const alert = id === 'alertmanager'
  const oldSecret = owned && previous.keelPipeline.webhookSecret
  if (oldSecret && typeof oldSecret !== 'string')
    throw Error('Check the webhook Secret reference under Helm.')
  const webhookSecret =
    alert && !a.disableWebhook ? a.webhookSecret || oldSecret || '' : ''
  const changeReceiver = alert && (a.webhookSecret || a.disableWebhook)
  const healthy = ['ready', 'empty'].includes(source?.status)
  if (source?.status === 'denied' && id !== 'metricsServer')
    throw Error('Cannot safely reuse ' + name + '. Discovery access denied.')
  const action =
    owned &&
    ((!healthy && source?.status !== 'denied') ||
      current.status !== 'deployed' ||
      (changeReceiver && webhookSecret !== (oldSecret || '')))
      ? 'repair'
      : source?.status === 'missing'
        ? 'install'
        : 'reuse'
  if (changeReceiver && action === 'reuse' && !owned)
    throw Error(
      'Existing Alertmanager routing belongs to another installation. Leave the webhook fields unchanged.',
    )
  const data = { id, name, action, endpoint: source?.endpoint || '' }
  if (action === 'reuse') {
    if (id === 'metricsServer') {
      if (!healthy)
        warnings.push(
          'Metrics API not verified. ' +
            (source?.detail || 'Check API availability.'),
        )
      return { data, warnings }
    }
    if (!healthy || !source.endpoint)
      throw Error(
        'Cannot safely reuse ' +
          name +
          '. ' +
          (source?.detail || 'Check discovery and access.'),
      )
    const service = await request(a, servicePath(data.endpoint, false))
    const endpoint = destination(service, id, data.endpoint)
    if (
      owned &&
      (endpoint.namespace !== namespace ||
        service.metadata.annotations?.['meta.helm.sh/release-name'] !== release)
    )
      throw Error(
        name +
          ' discovery points at a different release. Inspect the Services before repairing the pipeline.',
      )
    if (source.endpoints?.length > 1)
      warnings.push(
        name +
          ' has multiple Services. Check the selected destination ' +
          endpoint.key +
          '.',
      )
    if (id === 'prometheus') {
      const flags = await proxy(
        a,
        servicePath(endpoint.key) + '/api/v1/status/flags',
      )
      if (String(flags?.data?.['web.enable-remote-write-receiver']) !== 'true')
        throw Error(
          'Prometheus requires --web.enable-remote-write-receiver. Choose VictoriaMetrics or enable the receiver first.',
        )
    }
    return {
      data,
      endpoint,
      warnings,
      webhookSecret,
      owned,
      revision: current?.revision,
    }
  }
  if (current && !owned)
    throw Error(
      'Release ' + release + ' already exists. Inspect it under Helm.',
    )
  if (
    owned &&
    (!['deployed', 'failed'].includes(current.status) ||
      !isDeepStrictEqual(previous, chartValues(chart, namespace, oldSecret)))
  )
    throw Error(
      'Inspect ' +
        release +
        ' under Helm. Automatic repair cannot overwrite custom values or a pending operation.',
    )

  const values = stringify(chartValues(chart, namespace, webhookSecret))
  const yaml = await run(
    { ...a, op: 'monitor.preview', release, values },
    chart,
    version,
  )
  const resources = inventory(yaml)
  const services = parseAllDocuments(yaml)
    .map((d) => d.toJS())
    .filter((o) => o?.kind === 'Service')
  const service =
    services.find((s) => s.spec.clusterIP !== 'None') || services[0]
  if (!service || service.metadata.namespace !== namespace)
    throw Error('No matching rendered Service for ' + name + '.')
  const endpoint = destination(service, id)
  return {
    data: {
      ...data,
      release,
      version: chart.version,
      sha256: chart.sha256,
      endpoint: endpoint.key,
    },
    chart,
    values,
    resources,
    endpoint,
    warnings,
    webhookSecret,
    owned,
    revision: current?.revision,
    expectedRelease: owned
      ? {
          revision: Number(current.revision),
          updated: current.updated,
          status: current.status,
          values: previous,
        }
      : undefined,
  }
}
