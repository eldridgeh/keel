// This function is serialized by Playwright. Keep it entirely self-contained.
export function installFixture() {
  globalThis.calls = []
  const workspaces = [{ id: 'checkout', name: 'checkout-api' }]
  const forwards = new Map()
  const repos = [{ name: 'atlas', url: 'https://charts.example.org' }]
  const manifests = new Map()
  const uploads = new Map()
  // Synthetic 15-second samples for the checkout incident in browser tests.
  let sample = 0
  const cpuMilli = [
    76, 89, 86, 112, 91, 99, 138, 132, 115, 141, 96, 105, 116, 176, 158, 133,
    152, 195, 176, 189, 157, 164, 202, 174, 182,
  ]
  const memoryMi = [
    145, 148, 153, 161, 158, 167, 174, 178, 164, 171, 181, 193, 202, 211, 196,
    202, 217, 222, 229, 235, 228, 237, 244, 251, 255,
  ]
  const contexts = ['atlas-prod', 'harbor-dev'].map((name) => ({
    name,
    cluster: name,
    namespace: 'commerce',
  }))
  let settings = {
    config: '',
    context: 'atlas-prod',
    namespace: 'commerce',
    kind: 'deployments.apps',
    name: 'checkout-api',
  }
  const catalogs = {
    commerce: [
      'checkout-api',
      'cart-service',
      'catalog-api',
      'inventory',
      'notifications',
      'payment-worker',
      'storefront',
      'webhooks',
    ],
    accounts: [
      'auth-service',
      'billing-api',
      'mail-worker',
      'portal',
      'profiles',
    ],
    delivery: ['build-agent', 'event-listener', 'results-api', 'webhook'],
  }
  const namespaceNames = [...Object.keys(catalogs), 'default', 'kube-system']
  const resources = [
    ['deployments.apps', 'Deployment'],
    ['pods', 'Pod'],
    ['services', 'Service'],
    ['endpointslices.discovery.k8s.io', 'EndpointSlice'],
    ['replicasets.apps', 'ReplicaSet'],
    ['configmaps', 'ConfigMap'],
    ['secrets', 'Secret'],
    ['jobs.batch', 'Job'],
    ['cronjobs.batch', 'CronJob'],
    ['ingresses.networking.k8s.io', 'Ingress'],
    ['httproutes.gateway.networking.k8s.io', 'HTTPRoute'],
    ['pipelineruns.tekton.dev', 'PipelineRun'],
    ['events', 'Event'],
    ['nodes', 'Node', false],
    ['namespaces', 'Namespace', false],
    [
      'customresourcedefinitions.apiextensions.k8s.io',
      'CustomResourceDefinition',
      false,
    ],
  ].map(([resource, kind, namespaced = true]) => ({
    resource,
    kind,
    namespaced,
  }))
  const revision = 'deployment.kubernetes.io/revision'
  const now = Date.now()
  const when = (seconds) => new Date(now - seconds * 1000).toISOString()
  const owner = ({ apiVersion, kind, metadata: { name, uid } }) => [
    { apiVersion, kind, name, uid, controller: true, blockOwnerDeletion: true },
  ]
  const ref = ({ apiVersion, kind, metadata: { name, uid, namespace } }) => ({
    apiVersion,
    kind,
    name,
    uid,
    namespace,
  })
  const condition = (type, ok = true) => ({
    type,
    status: ok ? 'True' : 'False',
    lastTransitionTime: when(480),
  })
  let serial = 0
  function object(kind, name, namespace, age, apiVersion = 'v1', labels = {}) {
    return {
      apiVersion,
      kind,
      metadata: {
        name,
        ...(namespace && { namespace }),
        labels,
        uid: 'c215bd5f-3826-4c7b-9c01-' + String(++serial).padStart(12, '0'),
        resourceVersion: String(1099112 + serial),
        creationTimestamp: when(age),
      },
    }
  }
  function cluster(context) {
    const db = Object.fromEntries(
      resources.map(({ resource }) => [resource, []]),
    )
    db.namespaces = namespaceNames.map((name) => ({
      ...object('Namespace', name, null, 15206400),
      status: { phase: 'Active' },
    }))
    db.nodes = [1, 2, 3].map((i) => ({
      ...object('Node', 'worker-0' + i, null, 1786000 * i),
      spec: {},
      status: {
        conditions: [condition('Ready')],
        addresses: [{ type: 'InternalIP', address: '10.0.1.' + i }],
        nodeInfo: {
          kubeletVersion: 'v1.34.3',
          osImage: 'Ubuntu 24.04 LTS',
          architecture: 'amd64',
        },
        capacity: { cpu: '8', memory: '16384Mi', pods: '110' },
      },
    }))
    function event(obj, age, reason, message, count = 1, type = 'Normal') {
      db.events.push({
        ...object(
          'Event',
          obj.metadata.name + '.' + serial,
          obj.metadata.namespace,
          age,
        ),
        reason,
        message,
        count,
        type,
        involvedObject: ref(obj),
        lastTimestamp: when(age),
        firstTimestamp: when(age + (count - 1) * 60),
        source: {
          component: obj.kind === 'Pod' ? 'kubelet' : 'deployment-controller',
        },
      })
    }
    for (const [ns, names] of Object.entries(catalogs)) {
      names.forEach((name, i) => {
        const incident = context === 'atlas-prod' && name === 'checkout-api'
        const labels = { app: name }
        const replicas = [3, 2, 4, 2, 1, 3, 4, 2][i]
        const ready = replicas - Number(incident)
        const rev = incident ? 42 : i + 18
        const template = (r) => ({
          metadata: { labels },
          spec: {
            containers: [
              {
                name: 'app',
                image:
                  'ghcr.io/atlas/' + name + ':v2.8.' + (r >= rev - 1 ? 1 : 0),
                ports: [{ name: 'http', containerPort: 8080 }],
                resources: {
                  requests: { cpu: '100m', memory: '128Mi' },
                  limits: {
                    cpu: '500m',
                    memory: incident && r === rev ? '256Mi' : '512Mi',
                  },
                },
                readinessProbe: {
                  httpGet: { path: '/ready', port: 'http' },
                  periodSeconds: 10,
                },
              },
            ],
          },
        })
        const dep = object(
          'Deployment',
          name,
          ns,
          4752000 + i * 312000,
          'apps/v1',
          labels,
        )
        dep.metadata.annotations = { [revision]: String(rev) }
        dep.metadata.generation = rev
        dep.spec = {
          replicas,
          selector: { matchLabels: labels },
          template: template(rev),
        }
        dep.status = {
          observedGeneration: rev,
          replicas,
          readyReplicas: ready,
          availableReplicas: ready,
          updatedReplicas: incident ? 1 : replicas,
          unavailableReplicas: replicas - ready,
          conditions: [
            {
              ...condition('Available', !incident),
              reason: incident
                ? 'MinimumReplicasUnavailable'
                : 'MinimumReplicasAvailable',
            },
            {
              ...condition('Progressing'),
              reason: incident ? 'ReplicaSetUpdated' : 'NewReplicaSetAvailable',
            },
          ],
        }
        db['deployments.apps'].push(dep)
        const age = incident ? 480 : 100000 * (i + 1)
        const hashes = ['86fc7', '5b94c', '68d7f']
        hashes.forEach((hash, j) => {
          const r = rev - j
          const n = incident ? [1, 2, 0][j] : j ? 0 : replicas
          const rsLabels = { ...labels, 'pod-template-hash': hash }
          const rs = object(
            'ReplicaSet',
            name + '-' + hash,
            ns,
            age + j * 864000,
            'apps/v1',
            rsLabels,
          )
          rs.metadata.ownerReferences = owner(dep)
          rs.metadata.annotations = { [revision]: String(r) }
          rs.spec = {
            replicas: n,
            selector: { matchLabels: rsLabels },
            template: template(r),
          }
          rs.spec.template.metadata.labels = rsLabels
          rs.status = { replicas: n, readyReplicas: incident && !j ? 0 : n }
          db['replicasets.apps'].push(rs)
          for (let k = 0; k < n; k++) {
            const bad = incident && j === 0
            const index = bad ? 2 : k
            const pod = object(
              'Pod',
              rs.metadata.name +
                '-' +
                ['h7x2m', 'q9b4w', 'kd8zv', 'rp7mg'][index],
              ns,
              age + j * 864000 - 1,
              'v1',
              rsLabels,
            )
            pod.metadata.ownerReferences = owner(rs)
            pod.spec = {
              ...template(r).spec,
              nodeName: db.nodes[(index + i) % 3].metadata.name,
            }
            pod.status = {
              phase: 'Running',
              podIP: '10.42.' + (serial % 4) + '.' + ((serial % 250) + 1),
              startTime: pod.metadata.creationTimestamp,
              conditions: [condition('PodScheduled'), condition('Ready', !bad)],
              containerStatuses: [
                {
                  name: 'app',
                  image: pod.spec.containers[0].image,
                  ready: !bad,
                  restartCount: bad ? 6 : 0,
                  state: bad
                    ? {
                        waiting: {
                          reason: 'CrashLoopBackOff',
                          message: 'Back-off restarting failed container app',
                        },
                      }
                    : {
                        running: { startedAt: pod.metadata.creationTimestamp },
                      },
                  lastState: bad
                    ? {
                        terminated: {
                          reason: 'OOMKilled',
                          exitCode: 137,
                          startedAt: when(64),
                          finishedAt: when(12),
                        },
                      }
                    : {},
                },
              ],
            }
            db.pods.push(pod)
            if (bad) {
              event(
                pod,
                5,
                'BackOff',
                'Back-off restarting failed container app in pod ' +
                  pod.metadata.name,
                6,
                'Warning',
              )
              event(pod, 65, 'Started', 'Started container app', 6)
            }
          }
        })
        event(
          dep,
          age,
          'ScalingReplicaSet',
          'Scaled up replica set ' +
            name +
            '-86fc7 to ' +
            (incident ? 1 : replicas) +
            ' from 0',
        )
        if (incident)
          event(
            dep,
            age - 1,
            'ScalingReplicaSet',
            'Scaled down replica set checkout-api-5b94c to 2 from 3',
          )
        db.services.push({
          ...object('Service', name, ns, 2680000, 'v1', labels),
          spec: {
            selector: labels,
            type: 'ClusterIP',
            clusterIP: '10.96.1.' + (serial % 250),
            ports: [
              { name: 'http', port: 80, targetPort: 8080, protocol: 'TCP' },
            ],
          },
        })
        const service = db.services.at(-1)
        const slice = object(
          'EndpointSlice',
          name + '-c6kh7',
          ns,
          2680000,
          'discovery.k8s.io/v1',
          {
            'kubernetes.io/service-name': name,
            'endpointslice.kubernetes.io/managed-by':
              'endpointslice-controller.k8s.io',
          },
        )
        slice.metadata.ownerReferences = owner(service)
        db['endpointslices.discovery.k8s.io'].push({
          ...slice,
          addressType: 'IPv4',
          ports: [{ name: 'http', protocol: 'TCP', port: 8080 }],
          // Read current pod references and readiness even after a rollback.
          get endpoints() {
            return db.pods
              .filter(
                (p) =>
                  p.metadata.namespace === ns && p.metadata.labels.app === name,
              )
              .map((p) => {
                const ready = p.status.containerStatuses.every((c) => c.ready)
                return {
                  addresses: [p.status.podIP],
                  conditions: { ready, serving: ready, terminating: false },
                  nodeName: p.spec.nodeName,
                  targetRef: ref(p),
                }
              })
          },
        })
      })
      db.configmaps.push({
        ...object('ConfigMap', 'app-settings', ns, 86400),
        data: { LOG_LEVEL: 'info', HTTP_PORT: '8080' },
      })
    }
    db.events.sort(
      (x, y) => Date.parse(y.lastTimestamp) - Date.parse(x.lastTimestamp),
    )
    db['httproutes.gateway.networking.k8s.io'].push({
      ...object(
        'HTTPRoute',
        'checkout',
        'commerce',
        86400,
        'gateway.networking.k8s.io/v1',
      ),
      spec: {
        parentRefs: [{ name: 'edge' }],
        hostnames: ['checkout.example.org'],
        rules: [{ backendRefs: [{ name: 'checkout-api', port: 80 }] }],
      },
    })
    db['customresourcedefinitions.apiextensions.k8s.io'].push({
      ...object(
        'CustomResourceDefinition',
        'httproutes.gateway.networking.k8s.io',
        null,
        2380000,
        'apiextensions.k8s.io/v1',
      ),
      spec: {
        group: 'gateway.networking.k8s.io',
        scope: 'Namespaced',
        names: {
          kind: 'HTTPRoute',
          plural: 'httproutes',
          singular: 'httproute',
        },
        versions: [{ name: 'v1', served: true, storage: true }],
      },
    })
    db['pipelineruns.tekton.dev'].push({
      ...object(
        'PipelineRun',
        'checkout-build-42',
        'delivery',
        1300,
        'tekton.dev/v1',
      ),
      spec: { pipelineRef: { name: 'checkout-build' } },
      status: {
        conditions: [condition('Succeeded')],
        startTime: when(1300),
        completionTime: when(775),
      },
    })
    db['cronjobs.batch'].push({
      ...object('CronJob', 'reconcile-orders', 'commerce', 634000, 'batch/v1'),
      spec: {
        schedule: '0 * * * *',
        jobTemplate: {
          spec: {
            template: {
              spec: {
                restartPolicy: 'Never',
                containers: [
                  {
                    name: 'app',
                    image: 'ghcr.io/atlas/reconcile-orders:v1.4.0',
                  },
                ],
              },
            },
          },
        },
      },
      status: { lastScheduleTime: when(1200) },
    })
    return db
  }
  const data = Object.fromEntries(
    contexts.map(({ name }) => [name, cluster(name)]),
  )
  function logs(a, pod) {
    const bad = pod.status.containerStatuses[0].restartCount > 0
    if (a.previous && !bad)
      throw Error('Previous terminated container app not found.')
    const entries = [
      [63, 'INFO', 'Listening on :8080'],
      [56, 'INFO', 'Worker started · build v2.8.1'],
      [33, 'INFO', 'GET /healthz  200  2ms'],
      [19, 'INFO', 'GET /ready  200  4ms'],
      ...(bad
        ? [
            [14, 'WARN', 'Heap pressure · 244 MiB of 256 MiB'],
            [13, 'ERROR', 'Allocation failed · worker shutting down'],
          ]
        : [
            [11, 'INFO', 'POST /orders  201  12ms'],
            [4, 'INFO', 'GET /ready  200  3ms'],
          ]),
    ]
    return entries
      .filter(([s]) => !a.sinceSeconds || s <= a.sinceSeconds)
      .slice(a.tail === 0 ? entries.length : a.tail > 0 ? -a.tail : 0)
      .map(
        ([s, level, message], i) =>
          (a.timestamps === false ? '' : when(s) + ' ') +
          (i % 2 ? JSON.stringify({ level, message }) : level + ' ' + message),
      )
      .join('\n')
  }
  // YAML for the simple object, sequence and scalar shapes in this fixture.
  function yaml(value, indent = '') {
    return Object.entries(value)
      .map(([k, v]) => {
        const prefix = indent + (Array.isArray(value) ? '-' : k + ':')
        return (
          prefix +
          (v && typeof v === 'object' && Object.keys(v).length
            ? '\n' + yaml(v, indent + '  ')
            : ' ' + JSON.stringify(v))
        )
      })
      .join('\n')
  }
  async function request(key, a) {
    if (key !== 'keel.request') throw Error('Unexpected request ' + key)
    globalThis.calls.push(structuredClone(a))
    const db = data[a.context || settings.context]
    const list = (kind) =>
      (db[kind] || []).filter(
        ({ metadata: m }) =>
          (!a.namespace || !m.namespace || m.namespace === a.namespace) &&
          (!a.selector ||
            a.selector.split(',').every((part) => {
              const [k, v] = part.split('=')
              return m.labels[k] === v
            })),
      )
    const get = (kind) => {
      const item = list(kind).find((obj) => obj.metadata.name === a.name)
      if (!item) throw Error(kind + '/' + a.name + ' not found')
      return item
    }
    switch (a.op) {
      case 'upload': {
        const id = a.id || String(++serial)
        uploads.set(id, (uploads.get(id) || '') + a.part)
        return { id }
      }
      case 'finish': {
        const assembled = uploads.get(a.id)
        uploads.delete(a.id)
        return request(key, JSON.parse(assembled))
      }
      case 'settings':
        return settings
      case 'save':
        settings = { ...settings, ...a }
        delete settings.op
        return true
      case 'targets':
        return {
          bots: [
            { id: 'ops', name: 'Operations' },
            { id: 'dev', name: 'Backend' },
          ],
          workspaces,
        }
      case 'send':
        return 'Sent to Orca'
      case 'contexts':
        return {
          contexts,
          current: 'atlas-prod',
          binding: 'test-binding',
          helmDriver: 'secret',
        }
      case 'access.check':
        return { allowed: true }
      case 'manifestChecks':
        return a.checkMissing
          ? []
          : ['get', 'patch'].map((verb) => ({
              verb,
              kind: a.kind,
              namespace: a.namespace,
              name: a.name,
            }))
      case 'namespaces':
        return namespaceNames
      case 'resources':
        return resources
      case 'list':
        return list(a.kind)
      case 'get':
        return get(a.kind)
      case 'yaml':
        return (
          manifests.get(get(a.kind).metadata.uid) ?? yaml(get(a.kind)) + '\n'
        )
      case 'describe': {
        const o = get(a.kind)
        return [
          'Name:          ' + o.metadata.name,
          'Namespace:     ' + (o.metadata.namespace || ''),
          'Kind:          ' + o.kind,
          'Created:       ' + o.metadata.creationTimestamp,
          'Labels:        ' +
            Object.entries(o.metadata.labels)
              .map((pair) => pair.join('='))
              .join(', '),
          'Spec:',
          yaml(o.spec || {}, '  '),
          'Status:',
          yaml(o.status || {}, '  '),
        ].join('\n')
      }
      case 'revisions':
        return list('replicasets.apps').filter((rs) =>
          rs.metadata.ownerReferences.some(
            (o) => o.name === a.name && (!a.uid || o.uid === a.uid),
          ),
        )
      case 'events':
        return list('events').filter(({ involvedObject: o }) =>
          a.uid ? o.uid === a.uid : !a.name || o.name === a.name,
        )
      case 'followLogs':
      case 'logs':
        return logs(a, get('pods'))
      case 'metrics': {
        const timestamp = new Date().toISOString()
        return list('pods').map(({ metadata, status }, i) => {
          const bad = status.containerStatuses[0].restartCount > 0
          const step = bad ? Math.min(sample++, cpuMilli.length - 1) : 0
          return {
            apiVersion: 'metrics.k8s.io/v1beta1',
            kind: 'PodMetrics',
            metadata,
            timestamp,
            window: '15s',
            containers: [
              {
                name: 'app',
                usage: {
                  cpu: (bad ? cpuMilli[step] : 84 + ((i * 31) % 90)) + 'm',
                  memory:
                    (bad ? memoryMi[step] : 166 + ((i * 87) % 161)) + 'Mi',
                },
              },
            ],
          }
        })
      }
      case 'nodeMetrics':
        return db.nodes.map(({ metadata }, i) => ({
          apiVersion: 'metrics.k8s.io/v1beta1',
          kind: 'NodeMetrics',
          metadata,
          timestamp: new Date().toISOString(),
          window: '15s',
          usage: { cpu: 1930 + 351 * i + 'm', memory: 6823 + i * 578 + 'Mi' },
        }))
      // Model the visible outcomes of the test flows without touching kubectl.
      case 'diff':
      case 'apply': {
        const obj = get(a.kind)
        const uid = obj.metadata.uid
        const old = manifests.get(uid) ?? yaml(obj) + '\n'
        if (a.op === 'diff') {
          const previous = old.split('\n'),
            next = a.yaml.split('\n')
          return [...new Set([...previous.keys(), ...next.keys()])]
            .filter((i) => previous[i] !== next[i])
            .flatMap((i) => [
              previous[i] != null && '-' + previous[i],
              next[i] != null && '+' + next[i],
            ])
            .filter(Boolean)
            .join('\n')
        }
        manifests.set(uid, a.yaml)
        return a.kind + '/' + a.name + ' configured'
      }
      case 'delete': {
        const obj = get(a.kind)
        db[a.kind] = db[a.kind].filter((other) => other !== obj)
        return a.kind + '/' + a.name + ' deleted'
      }
      case 'scale': {
        const obj = get(a.kind)
        obj.spec.replicas = Number(a.replicas)
        obj.metadata.generation = (obj.metadata.generation || 0) + 1
        return a.kind + '/' + a.name + ' scaled'
      }
      case 'restart':
        return a.kind + '/' + a.name + ' restarted'
      case 'runJob': {
        const cronjob = get('cronjobs.batch')
        db['jobs.batch'].push({
          ...object('Job', a.jobName, a.namespace, 0, 'batch/v1'),
          spec: cronjob.spec.jobTemplate.spec,
          status: { active: 1 },
        })
        return 'job.batch/' + a.jobName + ' created'
      }
      case 'rollback': {
        const dep = get('deployments.apps')
        manifests.delete(dep.metadata.uid)
        const sets = list('replicasets.apps').filter(
          (rs) => rs.metadata.ownerReferences[0].uid === dep.metadata.uid,
        )
        const target =
          sets.find(
            (rs) => rs.metadata.annotations[revision] === String(a.revision),
          ) ?? sets[1]
        const count = dep.spec.replicas
        const rev = String(Number(dep.metadata.annotations[revision]) + 1)
        dep.metadata.annotations[revision] = target.metadata.annotations[
          revision
        ] = rev
        dep.metadata.generation++
        dep.spec.template = structuredClone(target.spec.template)
        delete dep.spec.template.metadata.labels['pod-template-hash']
        dep.status = {
          replicas: count,
          readyReplicas: count,
          availableReplicas: count,
          updatedReplicas: count,
          observedGeneration: dep.metadata.generation,
          conditions: [condition('Available')],
        }
        for (const rs of sets) {
          rs.spec.replicas = rs === target ? count : 0
          rs.status = {
            replicas: rs.spec.replicas,
            readyReplicas: rs.spec.replicas,
          }
        }
        db['replicasets.apps'].sort(
          (x, y) =>
            Number(y.metadata.annotations[revision]) -
            Number(x.metadata.annotations[revision]),
        )
        for (const pod of list('pods').filter(
          (p) => p.metadata.labels.app === a.name,
        )) {
          pod.metadata.name =
            target.metadata.name + '-' + pod.metadata.name.slice(-5)
          pod.metadata.ownerReferences = owner(target)
          pod.metadata.labels = target.spec.template.metadata.labels
          pod.spec.containers = target.spec.template.spec.containers
          pod.status.conditions = [
            condition('PodScheduled'),
            condition('Ready'),
          ]
          Object.assign(pod.status.containerStatuses[0], {
            ready: true,
            restartCount: 0,
            state: { running: { startedAt: when(0) } },
            lastState: {},
          })
        }
        return 'deployment.apps/' + a.name + ' rolled back'
      }
      case 'ops.workspaces':
        return workspaces
      case 'ops.exec':
        return a.argv[0] === 'hostname' ? a.name : 'uid=1000(app) gid=1000(app)'
      case 'ops.shell':
        return { id: 'fixture-terminal' }
      case 'ops.forwards':
        return [...forwards.values()]
      case 'ops.forward': {
        const { context, namespace, remote } = a,
          key = String(++serial),
          local = String(a.local || 30000 + serial)
        forwards.set(key, {
          key,
          context,
          namespace,
          remote,
          local,
          target: a.kind.split('.')[0].replace(/s$/, '') + '/' + a.name,
        })
        return local
      }
      case 'ops.stop':
        return forwards.delete(a.key)
      case 'ops.repos':
        return repos
      case 'ops.repoAdd':
        repos.push({ name: a.repo, url: a.url })
        return 'Repository added'
      case 'ops.repoRemove':
        repos.splice(
          repos.findIndex((r) => r.name === a.repo),
          1,
        )
        return 'Repository removed'
      case 'ops.repoUpdate':
        return 'Repositories updated'
      case 'ops.releases':
        return list('deployments.apps')
          .slice(0, 4)
          .map(({ metadata: m }) => ({
            name: m.name,
            namespace: m.namespace,
            chart: m.name + '-1.3.0',
            app_version: '2.8.1',
            revision: '3',
            status: 'deployed',
            updated: when(480),
          }))
      case 'ops.history':
        return [1, 2, 3].map((n) => ({
          revision: n,
          chart: a.release + '-1.' + n + '.0',
          status: n === 3 ? 'deployed' : 'superseded',
          description: n === 1 ? 'Install complete' : 'Upgrade complete',
        }))
      case 'ops.values':
        return 'replicaCount: 3\nimage:\n  tag: v2.8.1\n'
      case 'ops.install':
      case 'ops.upgrade':
      case 'ops.uninstall':
      case 'ops.rollback':
        return 'Release updated'
      default:
        throw Error('Unexpected fixture operation ' + a.op)
    }
  }
  globalThis.orca = {
    files: { saveAs: async () => ({ status: 'saved' }) },
    plugin: {
      request: async (key, a) => structuredClone(await request(key, a)),
    },
  }
}

export async function allowReview({ op }) {
  if (op !== 'access.check') throw Error('Unexpected permission request ' + op)
  return { allowed: true }
}
