import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { manifests, rules } from '../src/collector.mjs'

const namespace = 'observe'
const service = (name, port, portName, ns = 'existing') => ({
  name,
  namespace: ns,
  port,
  portName,
  url: 'http://' + name + '.' + ns + '.svc:' + port,
})
const endpoints = {
  nodeExporter: service('linux-nodes', 80, 'collect', 'system'),
  kubeStateMetrics: service('objects', 8080, ''),
  victoriaMetrics: service('metrics', 8428, 'http'),
  victoriaLogs: service('logs', 9428, 'http'),
  victoriaTraces: service('traces', 10428, 'http'),
  alertmanager: service('notify', 9093, 'http'),
}
const prometheus = {
  ...endpoints,
  victoriaMetrics: undefined,
  prometheus: service('prometheus', 80, 'http'),
}
function fixture(targets = endpoints) {
  const objects = manifests({ namespace, endpoints: targets })
  const get = (kind, name) =>
    objects.find((o) => o.kind === kind && (!name || o.metadata.name === name))
  const pod = (name) =>
    (get('Deployment', name) || get('DaemonSet', name)).spec.template.spec
  const yaml = (name) => get('ConfigMap', name).data['config.yaml']
  const config = (name) => parse(yaml(name))
  return { objects, get, pod, yaml, config }
}

test('each collection Service selects its workload and only vmagent gets the proxy token', () => {
  const { objects, get } = fixture()
  assert.deepEqual(objects, fixture().objects)
  for (const o of objects) {
    assert.equal(
      o.metadata.namespace,
      o.kind.startsWith('Cluster') ? undefined : namespace,
    )
    if (!['DaemonSet', 'Deployment'].includes(o.kind)) continue
    const { name } = o.metadata
    const { spec, metadata } = o.spec.template
    const [container] = spec.containers
    const service = get('Service', name).spec
    assert.deepEqual(o.spec.selector.matchLabels, metadata.labels)
    assert.deepEqual(service.selector, metadata.labels)
    for (const port of service.ports)
      assert.ok(
        container.ports.some(
          (p) => p.name === port.targetPort && p.containerPort === port.port,
        ),
      )
    assert.match(container.image, /:v?\d+\.\d+\.\d+@sha256:[a-f0-9]{64}$/)
    assert.equal(spec.automountServiceAccountToken, name === 'keel-vmagent')
    assert.equal(
      spec.serviceAccountName,
      name === 'keel-vmagent' ? name : undefined,
    )
    assert.equal(container.securityContext.allowPrivilegeEscalation, false)
    assert.deepEqual(container.securityContext.capabilities.drop, ['ALL'])
    assert.ok(spec.volumes.some((v) => v.configMap?.name === name))
  }
  const binding = get('ClusterRoleBinding')
  assert.deepEqual(binding.subjects, [
    { kind: 'ServiceAccount', name: 'keel-vmagent', namespace },
  ])
  const role = get('ClusterRole', binding.roleRef.name)
  assert.equal(role.metadata.name, 'keel-vmagent')
  assert.equal(binding.metadata.name, role.metadata.name)
  assert.deepEqual(
    role.rules.find((r) => r.resources.includes('nodes/proxy')).verbs,
    ['get'],
  )
  assert.deepEqual(role.rules.flatMap((r) => r.resources).sort(), [
    'endpointslices',
    'nodes',
    'nodes/proxy',
    'pods',
    'services',
  ])
  assert.ok(
    role.rules.every((r) =>
      r.verbs.every((v) => ['list', 'watch', 'get'].includes(v)),
    ),
  )
})

test('discovery keeps only ready selected exporter ports and preserves object labels', () => {
  const { global, scrape_configs: jobs } = fixture().config('keel-vmagent')
  assert.deepEqual(global.external_labels, { keel_pipeline: namespace })
  assert.deepEqual(jobs.map((j) => j.job_name).sort(), [
    'cadvisor',
    'keel-otel',
    'kube-state-metrics',
    'kubelet',
    'node-exporter',
  ])
  const [node, state, otel] = jobs
  const [discovery] = node.kubernetes_sd_configs
  assert.equal(discovery.role, 'endpointslice')
  assert.deepEqual(discovery.namespaces.names, ['system'])
  assert.equal(
    discovery.selectors[0].label,
    'kubernetes.io/service-name=linux-nodes',
  )
  const port = new RegExp('^' + node.relabel_configs[0].regex + '$')
  assert.ok(port.test('linux-nodes;collect;true'))
  assert.ok(!port.test('linux-nodes;admin;true'))
  assert.ok(!port.test('linux-nodes;collect;false'))
  assert.equal(state.relabel_configs[0].regex, 'objects;;true')
  assert.ok(
    !state.relabel_configs.some((r) =>
      ['node', 'namespace', 'pod'].includes(r.target_label),
    ),
  )
  assert.equal(otel.relabel_configs[0].regex, 'keel-otel;metrics;true')
})

test('kubelet and cAdvisor use authenticated HTTPS to the API and maintain Pod identity', () => {
  const jobs = fixture().config('keel-vmagent').scrape_configs
  for (const job of jobs) {
    if (job.kubernetes_sd_configs[0].role !== 'node') {
      assert.equal(job.bearer_token_file, undefined)
      continue
    }
    assert.equal(job.scheme, 'https')
    assert.equal(job.follow_redirects, false)
    assert.ok(job.tls_config.ca_file.endsWith('/serviceaccount/ca.crt'))
    assert.ok(job.bearer_token_file.endsWith('/serviceaccount/token'))
    const replacement = (label) =>
      job.relabel_configs.find((r) => r.target_label === label).replacement
    assert.equal(replacement('__address__'), 'kubernetes.default.svc:443')
    const suffix = job.job_name === 'cadvisor' ? '/cadvisor' : ''
    assert.equal(
      replacement('__metrics_path__'),
      '/api/v1/nodes/$1/proxy/metrics' + suffix,
    )
  }
  const [uidRule] = jobs.find(
    (j) => j.job_name === 'cadvisor',
  ).metric_relabel_configs
  assert.deepEqual(uidRule.source_labels, ['id'])
  assert.equal(uidRule.target_label, 'pod_uid')
  const uid = '051a1d98-f8ff-478c-966f-2a476b112233'
  const regex = new RegExp('^' + uidRule.regex + '$')
  for (const path of [
    '/kubepods/burstable/pod' + uid + '/aabbcc',
    '/kubepods.slice/kubepods-burstable-pod' +
      uid.replaceAll('-', '_') +
      '.slice/cri-containerd-123.scope',
  ])
    assert.equal(path.replace(regex, uidRule.replacement), uid)
  assert.ok(!regex.test('/system.slice/containerd.service'))
})

test('collector tails CRI logs read-only, excludes itself, and forwards instrumented spans independently', () => {
  const { config, pod, get } = fixture()
  const { receivers, service, exporters, processors } = config('keel-otel')
  const daemon = pod('keel-otel')
  assert.deepEqual(
    daemon.volumes.filter((v) => v.hostPath).map((v) => v.hostPath.path),
    ['/var/log/pods'],
  )
  assert.ok(
    daemon.containers[0].volumeMounts.find(
      (v) => v.mountPath === '/var/log/pods',
    ).readOnly,
  )
  const log = receivers.file_log
  assert.deepEqual(log.include, ['/var/log/pods/*/*/*.log'])
  assert.ok(log.exclude[0].includes('observe_keel-otel-'))
  assert.ok(log.include_file_path)
  assert.equal(log.operators[0].type, 'container')
  assert.equal(log.resource['keel.source'], 'pod-logs')
  assert.deepEqual(service.pipelines.logs.receivers, ['file_log'])
  assert.deepEqual(service.pipelines.traces.receivers, ['otlp'])
  assert.equal(
    processors.resource.attributes.find((a) => a.key === 'keel.pipeline').value,
    namespace,
  )
  const ports = get('Service', 'keel-otel').spec.ports
  for (const [protocol, { endpoint }] of Object.entries(
    receivers.otlp.protocols,
  ))
    assert.equal(
      endpoint,
      '0.0.0.0:' + ports.find((p) => p.name === 'otlp-' + protocol).port,
    )
  for (const [signal, target] of [
    ['logs', endpoints.victoriaLogs],
    ['traces', endpoints.victoriaTraces],
  ]) {
    const route = service.pipelines[signal]
    assert.ok(route.processors.includes('resource'))
    assert.equal(
      exporters[route.exporters[0]][signal + '_endpoint'],
      target.url + '/insert/opentelemetry/v1/' + signal,
    )
  }
})

test('remote write, rule evaluation, and delivery use the same reviewed destinations', () => {
  for (const targets of [endpoints, prometheus]) {
    const { pod, config } = fixture(targets)
    const metrics = targets.victoriaMetrics || targets.prometheus
    const write = pod('keel-vmagent').containers[0].args
    const evaluate = pod('keel-vmalert').containers[0].args
    assert.ok(
      write.includes('-remoteWrite.url=' + metrics.url + '/api/v1/write'),
    )
    assert.equal(
      write.includes('-remoteWrite.forcePromProto=true'),
      !!targets.prometheus,
    )
    assert.ok(evaluate.includes('-datasource.url=' + metrics.url))
    assert.ok(evaluate.includes('-notifier.url=' + targets.alertmanager.url))
    const configured = config('keel-vmalert').groups[0].rules
    assert.deepEqual(
      configured.map((r) => r.alert),
      rules,
    )
    assert.ok(
      configured.every(
        (r) =>
          r.expr.includes('keel_pipeline="observe"') &&
          r.for &&
          r.annotations.summary,
      ),
    )
    assert.ok(
      configured.some((r) =>
        r.expr.includes('container_cpu_cfs_throttled_periods_total'),
      ),
    )
    assert.ok(configured.some((r) => r.expr.includes('CrashLoopBackOff')))
  }
})

test('changing an existing destination rolls only the workload whose configuration changed', () => {
  const a = fixture()
  const b = fixture({
    ...endpoints,
    victoriaLogs: service('new-logs', 80, 'web'),
  })
  const template = (plan, kind, name) => plan.get(kind, name).spec.template
  assert.notDeepEqual(
    template(a, 'DaemonSet', 'keel-otel').metadata.annotations,
    template(b, 'DaemonSet', 'keel-otel').metadata.annotations,
  )
  assert.deepEqual(
    template(a, 'Deployment', 'keel-vmagent'),
    template(b, 'Deployment', 'keel-vmagent'),
  )
})

// Optional offline validation with release binaries. No pods or servers start.
const bin = process.env.KEEL_COLLECTOR_BIN
if (bin)
  test('pinned vmagent, vmalert and otelcol-contrib accept the generated configuration', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'keel-collector-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    for (const targets of [endpoints, prometheus]) {
      const { yaml, pod } = fixture(targets)
      for (const [name, file, mode] of [
        ['keel-vmagent', 'vmagent-prod', '-dryRun'],
        ['keel-vmalert', 'vmalert-prod', '-dryRun'],
        ['keel-otel', 'otelcol-contrib', 'validate'],
      ]) {
        const path = join(dir, name + '.yaml')
        writeFileSync(path, yaml(name))
        const args = pod(name).containers[0].args.map((a) =>
          a.replace('/etc/keel/config.yaml', path),
        )
        execFileSync(join(bin, file), [mode, ...args], {
          timeout: 10000,
          stdio: 'pipe',
          env: { ...process.env, K8S_NODE_NAME: 'fixture' },
        })
      }
    }
  })
