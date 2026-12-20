// Synthetic detail responses used only by the browser harness. No cluster access.
export async function objectsFixture(a) {
  const now = Date.now()
  const ago = (seconds) => new Date(now - seconds * 1000).toISOString()
  const contexts = (globalThis.keelTestObjects ??= {})
  const state = (contexts[a.context + '/' + a.namespace] ??= {
    version: 1,
    keys: { LOG_LEVEL: 'info', HTTP_PORT: '8080' },
    binaryData: {},
    schedule: '0 * * * *',
    suspended: false,
    history: [1, 2, 3].map((i) => ({
      name: 'reconcile-orders-' + String(29810 - i),
      uid: 'run-' + i,
      kind: 'Job',
      state: i === 2 ? 'Failed' : 'Complete',
      started: ago(i * 3600 - 2400),
      ended: ago(i * 3600 - 2460),
    })),
  })
  const objectVersion = String(state.version)
  if (a.objectVersion && a.objectVersion !== objectVersion)
    throw Error('The object has changed.')
  switch (a.op) {
    case 'objects.scaling':
      return a.name === 'checkout-api'
        ? [
            {
              name: 'checkout-api',
              target: {
                kind: 'Deployment',
                name: 'checkout-api',
                apiVersion: 'apps/v1',
              },
              min: 2,
              max: 10,
              current: 3,
              desired: 4,
              lastScaleTime: ago(500),
              metrics: [
                {
                  type: 'Resource',
                  name: 'cpu',
                  target: { type: 'Utilization', averageUtilization: 75 },
                  current: { averageUtilization: 92 },
                },
              ],
              conditions: [
                {
                  type: 'ScalingActive',
                  status: 'True',
                  message: 'CPU utilization is above target.',
                },
              ],
              history: [
                {
                  time: ago(500),
                  reason: 'SuccessfulRescale',
                  message: 'New size 3. CPU utilization above target.',
                  count: 1,
                },
              ],
            },
          ]
        : []
    case 'objects.data':
      return {
        kind: 'ConfigMap',
        objectVersion,
        entries: ['data', 'binaryData'].flatMap((group) =>
          Object.entries(group === 'data' ? state.keys : state.binaryData).map(
            ([key, value]) => ({ key, group, value, bytes: value.length }),
          ),
        ),
      }
    case 'objects.updateData':
      for (const [group, changes] of Object.entries(
        JSON.parse(a.dataChanges),
      )) {
        const target = group === 'data' ? state.keys : state.binaryData
        for (const [key, next] of Object.entries(changes)) {
          if (next === null) delete target[key]
          else target[key] = next
        }
      }
      state.version++
      return 'ConfigMap updated'
    case 'objects.jobs':
      if (a.kind === 'jobs.batch')
        return {
          kind: 'Job',
          uid: a.name,
          objectVersion,
          active: 1,
          run: { state: 'Active', started: ago(24) },
          history: [],
        }
      return {
        kind: 'CronJob',
        uid: 'orders',
        objectVersion,
        suspended: state.suspended,
        schedule: state.schedule,
        concurrency: 'Allow',
        lastSchedule: ago(1200),
        lastSuccess: ago(1140),
        active: state.history.filter((r) => r.state === 'Active').length,
        history: state.history,
      }
    case 'objects.schedule':
      state.schedule = a.schedule ?? state.schedule
      state.suspended = a.suspend ?? state.suspended
      state.version++
      return 'CronJob updated'
    case 'objects.retry': {
      const name = 'reconcile-orders-' + String(++state.version)
      state.history.unshift({
        name,
        uid: name,
        kind: 'Job',
        state: 'Active',
        started: ago(0),
      })
      return { name, uid: name }
    }
    case 'objects.schema': {
      const definition = a.kind.startsWith('customresourcedefinitions')
      const route = definition || a.kind.startsWith('httproutes')
      const properties = route
        ? { hostnames: { type: 'array', items: { type: 'string' } } }
        : {
            pipelineRef: {
              type: 'object',
              properties: { name: { type: 'string' } },
            },
          }
      return {
        definition,
        kind: route ? 'HTTPRoute' : 'PipelineRun',
        apiVersion: route ? 'gateway.networking.k8s.io/v1' : 'tekton.dev/v1',
        versions: ['v1'],
        namespaced: true,
        objectVersion,
        columns: [],
        schema: { properties: { spec: { type: 'object', properties } } },
        values: definition
          ? undefined
          : {
              spec: route
                ? { hostnames: ['checkout.example.org'] }
                : { pipelineRef: { name: state.pipeline || 'checkout-build' } },
            },
      }
    }
    case 'objects.updateField':
      if (!a.preview) {
        state.version++
        if (a.fieldPath === '/spec/pipelineRef/name')
          state.pipeline = JSON.parse(a.fieldJson)
      }
      return { name: a.name, objectVersion, preview: a.preview }
    default:
      throw Error('Unknown test object operation.')
  }
}
