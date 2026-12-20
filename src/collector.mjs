import { createHash } from 'node:crypto'
import { stringify } from 'yaml'

// Multi-platform index digests from hub.docker.com/v2/repositories/<repo>/tags/<tag>.
// Keep vmagent/vmalert in step with the pinned single-server Helm chart.
const images = {
  vmagent:
    'victoriametrics/vmagent:v1.158.0@sha256:3eeb7e7607687d926a2d70379575e0e087715a61a1d779c5e808ab7ca87c69d3',
  vmalert:
    'victoriametrics/vmalert:v1.158.0@sha256:1c6ba1e3f3e627f8220f5e694ee15882958c0369b14bf2affc0d5058479950f1',
  otel: 'otel/opentelemetry-collector-contrib:0.167.0@sha256:f563e1c93442c64c14b6922c9ec92ef611b74af509987e17014e685d64f2b8d0',
}
const rbac = 'rbac.authorization.k8s.io'
const serviceAccount = '/var/run/secrets/kubernetes.io/serviceaccount'
const configPath = '/etc/keel/config.yaml'
const podLogs = '/var/log/pods'
const jobs = [
  'node-exporter',
  'kube-state-metrics',
  'keel-otel',
  'kubelet',
  'cadvisor',
]

function scrapePermissions(namespace) {
  // A fixed cluster-wide name lets ownership checks catch a second install
  // in another namespace before it duplicates every scrape and Pod log.
  const name = 'keel-vmagent'
  return [
    { apiVersion: 'v1', kind: 'ServiceAccount', metadata: { name, namespace } },
    {
      apiVersion: rbac + '/v1',
      kind: 'ClusterRole',
      metadata: { name },
      rules: [
        {
          apiGroups: [''],
          resources: ['nodes', 'pods', 'services'],
          verbs: ['list', 'watch'],
        },
        {
          apiGroups: ['discovery.k8s.io'],
          resources: ['endpointslices'],
          verbs: ['list', 'watch'],
        },
        // Proxy GET also grants privileged kubelet access. Only vmagent gets a token.
        { apiGroups: [''], resources: ['nodes/proxy'], verbs: ['get'] },
      ],
    },
    {
      apiVersion: rbac + '/v1',
      kind: 'ClusterRoleBinding',
      metadata: { name },
      roleRef: { apiGroup: rbac, kind: 'ClusterRole', name },
      subjects: [{ kind: 'ServiceAccount', name, namespace }],
    },
  ]
}

// Discover individual backends. A Service scrape would sample a different node
// on every request. Filter by port name because targetPort may differ from port.
function exporter(job_name, { name, namespace, portName, url }) {
  const scheme = url.startsWith('https:') ? 'https' : 'http'
  return {
    job_name,
    scheme,
    ...(scheme === 'https' && {
      tls_config: { server_name: new URL(url).hostname },
    }),
    kubernetes_sd_configs: [
      {
        role: 'endpointslice',
        namespaces: { names: [namespace] },
        selectors: [
          {
            role: 'endpointslice',
            label: 'kubernetes.io/service-name=' + name,
          },
        ],
      },
    ],
    relabel_configs: [
      {
        action: 'keep',
        source_labels: [
          '__meta_kubernetes_service_name',
          '__meta_kubernetes_endpointslice_port_name',
          '__meta_kubernetes_endpointslice_endpoint_conditions_ready',
        ],
        regex: [name, portName || '', 'true'].join(';'),
      },
      // kube-state-metrics already labels each object with its actual node.
      ...(job_name === 'kube-state-metrics'
        ? []
        : [
            {
              source_labels: [
                '__meta_kubernetes_endpointslice_endpoint_node_name',
              ],
              target_label: 'node',
            },
          ]),
    ],
  }
}

function kubelet(job_name) {
  const node = '__meta_kubernetes_node_name'
  return {
    job_name,
    scheme: 'https',
    kubernetes_sd_configs: [{ role: 'node' }],
    bearer_token_file: serviceAccount + '/token',
    tls_config: { ca_file: serviceAccount + '/ca.crt' },
    follow_redirects: false,
    // cgroupfs and systemd encode the Pod UID differently. Preserve the raw
    // cgroup id and leave pod_uid absent when neither representation matches.
    ...(job_name === 'cadvisor' && {
      metric_relabel_configs: [
        {
          source_labels: ['id'],
          regex:
            '.*[-/]pod([a-f0-9]{8})[-_]([a-f0-9]{4})[-_]([a-f0-9]{4})[-_]([a-f0-9]{4})[-_]([a-f0-9]{12})(?:[./].*|$)',
          target_label: 'pod_uid',
          replacement: '$1-$2-$3-$4-$5',
        },
      ],
    }),
    relabel_configs: [
      {
        target_label: '__address__',
        replacement: 'kubernetes.default.svc:443',
      },
      { source_labels: [node], target_label: 'node' },
      { source_labels: [node], target_label: 'instance' },
      {
        source_labels: [node],
        target_label: '__metrics_path__',
        replacement:
          '/api/v1/nodes/$1/proxy/metrics' +
          (job_name === 'cadvisor' ? '/cadvisor' : ''),
      },
    ],
  }
}

function scraping(namespace, endpoints) {
  return {
    global: {
      scrape_interval: '30s',
      scrape_timeout: '15s',
      external_labels: { keel_pipeline: namespace },
    },
    scrape_configs: [
      exporter('node-exporter', endpoints.nodeExporter),
      exporter('kube-state-metrics', endpoints.kubeStateMetrics),
      exporter('keel-otel', {
        name: 'keel-otel',
        namespace,
        portName: 'metrics',
        url: 'http://keel-otel:8888',
      }),
      kubelet('kubelet'),
      kubelet('cadvisor'),
    ],
  }
}

function alertRules(namespace) {
  const scope = 'keel_pipeline="' + namespace + '"'
  const state = scope + ',job="kube-state-metrics"'
  const rate = (metric) =>
    'sum by (namespace, pod, container) (rate(' +
    metric +
    '{' +
    scope +
    ',job="cadvisor",container!="",container!="POD",pod!=""}[5m]))'
  function rule(alert, expr, duration, summary, severity = 'warning') {
    return {
      alert,
      expr,
      for: duration,
      labels: { severity, keel_pipeline: namespace },
      annotations: { summary },
    }
  }
  return [
    rule(
      'KeelTargetDown',
      'up{' + scope + '} == 0',
      '5m',
      '{{ $labels.job }} on {{ $labels.instance }} has failed scrapes for 5 minutes.',
    ),
    rule(
      'KeelJobMissing',
      jobs
        .map((job) => 'absent(up{' + scope + ',job="' + job + '"})')
        .join(' or '),
      '5m',
      'No targets reported for {{ $labels.job }} for 5 minutes.',
      'critical',
    ),
    rule(
      'KeelNodeNotReady',
      'kube_node_status_condition{' +
        state +
        ',condition="Ready",status="true"} == 0',
      '5m',
      'Node {{ $labels.node }} is not ready.',
      'critical',
    ),
    rule(
      'KeelPodCrashLoop',
      'kube_pod_container_status_waiting_reason{' +
        state +
        ',reason="CrashLoopBackOff"} == 1',
      '5m',
      '{{ $labels.namespace }}/{{ $labels.pod }} is in CrashLoopBackOff.',
    ),
    rule(
      'KeelDeploymentUnavailable',
      'kube_deployment_status_replicas_unavailable{' + state + '} > 0',
      '10m',
      '{{ $labels.namespace }}/{{ $labels.deployment }} has unavailable replicas.',
    ),
    rule(
      'KeelCPUThrottling',
      rate('container_cpu_cfs_throttled_periods_total') +
        ' / ' +
        rate('container_cpu_cfs_periods_total') +
        ' > 0.25',
      '15m',
      '{{ $labels.namespace }}/{{ $labels.pod }} container {{ $labels.container }} is throttled in over 25% of CPU periods.',
    ),
  ]
}

export const rules = alertRules('').map((rule) => rule.alert)

function sendQueue() {
  return {
    sizer: 'items',
    queue_size: 16384,
    num_consumers: 4,
    batch: {
      enabled: true,
      min_size: 512,
      max_size: 1024,
      flush_timeout: '2s',
    },
  }
}

function collector(namespace, endpoints) {
  return {
    extensions: {
      health_check: { endpoint: '0.0.0.0:13133' },
      file_storage: { directory: '/data/offsets', create_directory: true },
    },
    receivers: {
      file_log: {
        include: [podLogs + '/*/*/*.log'],
        exclude: [podLogs + '/' + namespace + '_keel-otel-*/keel-otel/*.log'],
        start_at: 'end',
        storage: 'file_storage',
        include_file_path: true,
        include_file_name: false,
        operators: [{ type: 'container' }],
        resource: {
          'k8s.node.name': '${env:K8S_NODE_NAME}',
          'keel.source': 'pod-logs',
        },
        retry_on_failure: { enabled: true },
      },
      otlp: {
        protocols: {
          grpc: { endpoint: '0.0.0.0:4317' },
          http: { endpoint: '0.0.0.0:4318' },
        },
      },
    },
    processors: {
      memory_limiter: {
        check_interval: '1s',
        limit_mib: 300,
        spike_limit_mib: 64,
      },
      resource: {
        attributes: [
          { key: 'keel.pipeline', action: 'upsert', value: namespace },
        ],
      },
    },
    exporters: {
      'otlp_http/logs': {
        sending_queue: sendQueue(),
        logs_endpoint:
          endpoints.victoriaLogs.url + '/insert/opentelemetry/v1/logs',
        headers: {
          'VL-Stream-Fields':
            'keel.pipeline,k8s.namespace.name,k8s.container.name,k8s.node.name',
        },
      },
      'otlp_http/traces': {
        sending_queue: sendQueue(),
        traces_endpoint:
          endpoints.victoriaTraces.url + '/insert/opentelemetry/v1/traces',
      },
    },
    service: {
      extensions: ['health_check', 'file_storage'],
      telemetry: {
        metrics: {
          readers: [
            {
              pull: {
                exporter: { prometheus: { host: '0.0.0.0', port: 8888 } },
              },
            },
          ],
        },
      },
      pipelines: {
        logs: {
          receivers: ['file_log'],
          processors: ['memory_limiter', 'resource'],
          exporters: ['otlp_http/logs'],
        },
        traces: {
          receivers: ['otlp'],
          processors: ['memory_limiter', 'resource'],
          exporters: ['otlp_http/traces'],
        },
      },
    },
  }
}

function workload(
  namespace,
  { name, image, config, args, ports, memory, healthPort, storage },
) {
  const daemon = name === 'keel-otel'
  const scrape = name === 'keel-vmagent'
  const metadata = { name, namespace }
  const labels = {
    'app.kubernetes.io/name': name,
    'app.kubernetes.io/part-of': 'keel-monitoring',
  }
  const data = { 'config.yaml': stringify(config, { lineWidth: 0 }) }
  const checksum = createHash('sha256')
    .update(data['config.yaml'])
    .digest('hex')
  const volumes = [{ name: 'config', configMap: { name } }]
  const volumeMounts = [
    { name: 'config', mountPath: '/etc/keel', readOnly: true },
  ]
  if (storage) {
    volumes.push({ name: 'data', emptyDir: { sizeLimit: storage } })
    volumeMounts.push({ name: 'data', mountPath: '/data' })
  }
  if (daemon) {
    volumes.push({
      name: 'logs',
      hostPath: { path: podLogs, type: 'Directory' },
    })
    volumeMounts.push({ name: 'logs', mountPath: podLogs, readOnly: true })
  }
  const httpGet = { path: daemon ? '/' : '/health', port: healthPort }
  const container = {
    name,
    image,
    args,
    volumeMounts,
    ports: Object.entries(ports).map(([name, containerPort]) => ({
      name,
      containerPort,
    })),
    ...(daemon && {
      env: [
        {
          name: 'K8S_NODE_NAME',
          valueFrom: { fieldRef: { fieldPath: 'spec.nodeName' } },
        },
      ],
    }),
    securityContext: {
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    },
    resources: { requests: { cpu: '50m', memory: '96Mi' }, limits: { memory } },
    readinessProbe: { httpGet, timeoutSeconds: 3, periodSeconds: 5 },
    livenessProbe: {
      httpGet,
      timeoutSeconds: 5,
      initialDelaySeconds: 30,
      periodSeconds: 15,
    },
  }
  return [
    { apiVersion: 'v1', kind: 'ConfigMap', metadata: { ...metadata }, data },
    {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { ...metadata },
      spec: {
        selector: labels,
        ports: Object.entries(ports).map(([name, port]) => ({
          name,
          port,
          targetPort: name,
        })),
      },
    },
    {
      apiVersion: 'apps/v1',
      kind: daemon ? 'DaemonSet' : 'Deployment',
      metadata,
      spec: {
        ...(!daemon && { replicas: 1, strategy: { type: 'Recreate' } }),
        selector: { matchLabels: labels },
        template: {
          metadata: {
            labels,
            annotations: { 'keel.orca.dev/config-sha256': checksum },
          },
          spec: {
            nodeSelector: { 'kubernetes.io/os': 'linux' },
            ...(daemon && {
              tolerations: [{ operator: 'Exists', effect: 'NoSchedule' }],
            }),
            ...(scrape && { serviceAccountName: name }),
            automountServiceAccountToken: scrape,
            securityContext: {
              runAsUser: daemon ? 0 : 65534,
              runAsNonRoot: !daemon,
              ...(!daemon && { fsGroup: 65534 }),
              seccompProfile: { type: 'RuntimeDefault' },
            },
            containers: [container],
            volumes,
          },
        },
      },
    },
  ]
}

export function manifests({ namespace, endpoints }) {
  const metrics = endpoints.victoriaMetrics || endpoints.prometheus
  return [
    ...scrapePermissions(namespace),
    ...workload(namespace, {
      name: 'keel-vmagent',
      image: images.vmagent,
      config: scraping(namespace, endpoints),
      args: [
        '-promscrape.config=' + configPath,
        '-httpListenAddr=:8429',
        '-remoteWrite.url=' + metrics.url + '/api/v1/write',
        ...(!endpoints.victoriaMetrics
          ? ['-remoteWrite.forcePromProto=true']
          : []),
        '-remoteWrite.tmpDataPath=/data',
        '-remoteWrite.maxDiskUsagePerURL=1GB',
      ],
      ports: { http: 8429 },
      healthPort: 8429,
      memory: '512Mi',
      storage: '2Gi',
    }),
    ...workload(namespace, {
      name: 'keel-vmalert',
      image: images.vmalert,
      config: {
        groups: [
          {
            name: 'keel-kubernetes',
            interval: '30s',
            rules: alertRules(namespace),
          },
        ],
      },
      args: [
        '-rule=' + configPath,
        '-httpListenAddr=:8880',
        '-datasource.url=' + metrics.url,
        '-notifier.url=' + endpoints.alertmanager.url,
        '-external.url=http://keel-vmalert.' + namespace + '.svc:8880',
      ],
      ports: { http: 8880 },
      healthPort: 8880,
      memory: '256Mi',
    }),
    ...workload(namespace, {
      name: 'keel-otel',
      image: images.otel,
      config: collector(namespace, endpoints),
      args: ['--config=' + configPath],
      ports: { 'otlp-grpc': 4317, 'otlp-http': 4318, metrics: 8888 },
      healthPort: 13133,
      memory: '384Mi',
      storage: '128Mi',
    }),
  ]
}
