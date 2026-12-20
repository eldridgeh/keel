import { watch, closeWatches, displayItem } from './watch.mjs'
import { StringDecoder } from 'node:string_decoder'
import { diffLines } from 'diff'
import { parseAllDocuments, stringify } from 'yaml'
import { api, contexts, resources, resource, pathFor } from './client.mjs'

function segment(value, label) {
  if (
    typeof value !== 'string' ||
    !value ||
    value.startsWith('-') ||
    value === '.' ||
    value === '..' ||
    /[\s,/%\\\0]/.test(value)
  )
    throw Error('Invalid ' + label + '.')
  return value
}

function integer(value, min, label) {
  if (
    typeof value !== 'number' &&
    (typeof value !== 'string' || !/^-?\d+$/.test(value))
  )
    throw Error('Invalid ' + label + '.')
  const n = Number(value)
  if (!Number.isSafeInteger(n) || n < min) throw Error('Invalid ' + label + '.')
  return n
}

function type(
  a,
  kind = a.kind,
  apiVersion = kind === a.kind ? a.apiVersion : undefined,
) {
  return resource({ ...a, kind: segment(kind, 'resource type'), apiVersion })
}

async function named(a) {
  const name = segment(a.name, 'resource name')
  return pathFor(await type(a), a.namespace, name)
}

async function list(a, kind = a.kind, filters = {}) {
  const descriptor = await type(a, kind)
  const path = pathFor(descriptor, a.namespace)
  const paged = a.op === 'list' && a.pageSize !== undefined
  const size = paged ? Math.min(500, integer(a.pageSize, 1, 'page size')) : 500
  const query = new URLSearchParams({ limit: String(size), ...filters })
  if (paged && a.continueToken) query.set('continue', a.continueToken)
  const items = []
  for (;;) {
    const page = await api(a, path + '?' + query)
    if (!Array.isArray(page?.items))
      throw Error('Expected a Kubernetes resource list.')
    if (paged)
      return {
        items: a.forDisplay
          ? page.items.map((o) => displayItem(o, descriptor))
          : page.items.map((o) => ({
              kind: descriptor.kind,
              apiVersion: descriptor.apiVersion,
              ...o,
            })),
        continueToken: page.metadata?.continue || '',
        remaining: page.metadata?.remainingItemCount,
        resourceVersion: page.metadata?.resourceVersion || '',
      }
    for (const item of page.items) {
      // Items inside a typed list can omit their TypeMeta.
      item.kind ||= descriptor.kind
      item.apiVersion ||= descriptor.apiVersion
      items.push(item)
    }
    if (!page.metadata?.continue)
      return a.withVersion
        ? { items, resourceVersion: page.metadata?.resourceVersion || '' }
        : items
    query.set('continue', page.metadata.continue)
  }
}

const selector = (a) => (a.selector ? { labelSelector: a.selector } : {})
const eventTime = (e) =>
  e.series?.lastObservedTime ||
  e.lastTimestamp ||
  e.eventTime ||
  e.metadata.creationTimestamp

async function events(a) {
  const field = a.uid
    ? 'uid=' + segment(a.uid, 'UID')
    : a.name
      ? 'name=' + segment(a.name, 'resource name')
      : ''
  const rows = await list(
    a,
    'events',
    field ? { fieldSelector: 'involvedObject.' + field } : {},
  )
  return rows.sort(
    (x, y) => Date.parse(eventTime(y)) - Date.parse(eventTime(x)),
  )
}

function liveYaml(obj) {
  const { managedFields, ...metadata } = obj.metadata
  return stringify({ ...obj, metadata }, { lineWidth: 0 })
}

async function describe(a) {
  const obj = await api(a, await named(a))
  const { metadata: m, kind, apiVersion, ...fields } = obj
  const lines = [
    'Name:       ' + m.name,
    'Namespace:  ' + (m.namespace || 'Cluster'),
    'Kind:       ' + kind + ' (' + apiVersion + ')',
    'UID:        ' + m.uid,
    'Created:    ' + (m.creationTimestamp || 'Unknown'),
  ]
  if (m.deletionTimestamp)
    lines.push('Terminating since ' + m.deletionTimestamp)
  for (const owner of m.ownerReferences || [])
    lines.push('Owner:      ' + owner.kind + '/' + owner.name)
  const annotations = { ...m.annotations }
  delete annotations['kubectl.kubernetes.io/last-applied-configuration']
  if (kind === 'Secret') {
    fields.data = Object.fromEntries(
      Object.entries(fields.data || {}).map(([k, v]) => [
        k,
        Buffer.byteLength(v, 'base64') + ' bytes',
      ]),
    )
    delete fields.stringData
  }
  lines.push(
    '',
    stringify(
      {
        ...(m.labels && { labels: m.labels }),
        ...(Object.keys(annotations).length && { annotations }),
        ...(m.finalizers && { finalizers: m.finalizers }),
        ...fields,
      },
      { lineWidth: 100 },
    ),
    'Events',
  )
  try {
    const rows = await events({ ...a, uid: m.uid })
    if (!rows.length) lines.push('  No events returned.')
    for (const e of rows) {
      const count = e.series?.count || e.count || 1
      lines.push(
        '  ' +
          [
            eventTime(e),
            e.type,
            e.reason,
            '×' + count,
            e.message || e.note,
          ].join('  '),
      )
    }
  } catch (error) {
    lines.push('  Events unavailable. ' + error.message)
  }
  return lines.join('\n')
}

// Each panel session polls a bounded snapshot of one open log response.
const streams = new Map()
const maxLogBytes = 512 * 1024

function stopStream(key, stream) {
  clearTimeout(stream.idle)
  stream.cancel.abort()
  stream.reader?.destroy()
  if (streams.get(key) === stream) streams.delete(key)
}

export function closeStreams() {
  closeWatches()
  for (const [key, stream] of streams) stopStream(key, stream)
}

async function readStream(a, path, stream, ready) {
  const signal = stream.cancel.signal
  const decoder = new StringDecoder('utf8')
  try {
    const reader = await api(a, path, { stream: true, signal })
    if (signal.aborted) return reader.destroy()
    stream.reader = reader
    for await (const chunk of reader) {
      stream.text = (stream.text + decoder.write(chunk)).slice(-maxLogBytes)
      ready()
    }
    stream.text += decoder.end()
  } catch (error) {
    stream.error = error
  } finally {
    stream.finished = true
    ready()
  }
}

async function streamLogs(a, path, tail) {
  const key = JSON.stringify([a.session, a.config, a.context, path])
  let stream = streams.get(key)
  if (!stream) {
    stream = { cancel: new AbortController(), text: '' }
    stream.ready = new Promise((resolve) => {
      const timer = setTimeout(resolve, 350)
      readStream(a, path, stream, () => {
        clearTimeout(timer)
        resolve()
      })
    })
    streams.set(key, stream)
  }
  clearTimeout(stream.idle)
  stream.idle = setTimeout(() => stopStream(key, stream), 20000)
  stream.idle.unref()
  await stream.ready
  if (stream.finished) stopStream(key, stream)
  if (stream.error) throw stream.error
  const lines = stream.text.split('\n')
  if (!lines.at(-1)) lines.pop()
  return (tail > 0 ? lines.slice(-tail) : lines).join('\n')
}

async function logs(a) {
  if (a.uid) {
    const live = await api(
      a,
      await named({ ...a, kind: 'pods', apiVersion: 'v1' }),
    )
    if (live.metadata?.uid !== a.uid)
      throw Error(
        'Pod was replaced. Select the current pod before attaching logs.',
      )
  }
  const tail = integer(a.tail ?? 200, -1, 'log line count')
  const follow = a.op === 'followLogs' && !a.previous
  const query = new URLSearchParams()
  if (tail >= 0) query.set('tailLines', tail)
  if (a.container) query.set('container', a.container)
  if (a.timestamps !== false) query.set('timestamps', 'true')
  if (a.previous) query.set('previous', 'true')
  if (a.sinceSeconds)
    query.set('sinceSeconds', integer(a.sinceSeconds, 1, 'duration'))
  if (follow) query.set('follow', 'true')
  else query.set('limitBytes', maxLogBytes)
  const path =
    (await named({ ...a, kind: 'pods', apiVersion: 'v1' })) + '/log?' + query
  return follow ? streamLogs(a, path, tail) : api(a, path, { text: true })
}

const revision = (rs) =>
  Number(rs.metadata.annotations?.['deployment.kubernetes.io/revision'] || 0)

async function revisions(a) {
  const name = segment(a.name, 'resource name')
  if (!a.namespace) throw Error('Select the namespace of the deployment.')
  const owner =
    a.uid ||
    (
      await api(
        a,
        await named({ ...a, kind: 'deployments.apps', apiVersion: 'apps/v1' }),
      )
    ).metadata.uid
  const sets = await list(a, 'replicasets.apps', selector(a))
  return sets
    .filter((rs) =>
      rs.metadata.ownerReferences?.some(
        (o) => o.kind === 'Deployment' && o.name === name && o.uid === owner,
      ),
    )
    .sort((x, y) => revision(y) - revision(x))
}

function patch(a, path, body, format = 'merge-patch+json') {
  return api(a, path, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/' + format },
    body,
  })
}

async function rollback(a) {
  const number = integer(a.revision, 0, 'revision')
  const path = await named(a)
  const deployment = await api(a, path)
  if (deployment.kind !== 'Deployment')
    throw Error('Select a Deployment to roll back.')
  if (a.uid && deployment.metadata.uid !== a.uid)
    throw Error('The Deployment was replaced. Review its current revisions.')
  if (deployment.spec.paused)
    throw Error('Resume this Deployment before rolling back.')
  const sets = await revisions({ ...a, uid: deployment.metadata.uid })
  const target = number ? sets.find((rs) => revision(rs) === number) : sets[1]
  if (!target?.spec?.template)
    throw Error('The requested revision is no longer available.')
  const template = target.spec.template
  if (template.metadata?.labels)
    delete template.metadata.labels['pod-template-hash']
  // Replace, rather than merge, so fields introduced since this revision disappear.
  await patch(
    a,
    path,
    [
      {
        op: 'test',
        path: '/metadata/resourceVersion',
        value: deployment.metadata.resourceVersion,
      },
      { op: 'replace', path: '/spec/template', value: template },
    ],
    'json-patch+json',
  )
  return a.name + ' rollback requested to revision ' + revision(target)
}

async function runJob(a) {
  const name = segment(a.jobName, 'job name')
  const cron = await api(
    a,
    await named({ ...a, kind: 'cronjobs.batch', apiVersion: 'batch/v1' }),
  )
  if (a.uid && cron.metadata.uid !== a.uid)
    throw Error('The CronJob was replaced. Review its current template.')
  const template = cron.spec.jobTemplate
  const path = pathFor(await type(a, 'jobs.batch', 'batch/v1'), a.namespace)
  await api(a, path, {
    method: 'POST',
    body: {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name,
        namespace: a.namespace,
        labels: template.metadata?.labels,
        annotations: {
          ...template.metadata?.annotations,
          'cronjob.kubernetes.io/instantiate': 'manual',
        },
        ownerReferences: [
          {
            apiVersion: cron.apiVersion,
            kind: 'CronJob',
            name: cron.metadata.name,
            uid: cron.metadata.uid,
            controller: true,
          },
        ],
      },
      spec: template.spec,
    },
  })
  return 'Job ' + name + ' created'
}

// Strip API server bookkeeping from desired state and both sides of a diff.
function desired(obj) {
  const { status, ...out } = obj
  const {
    managedFields,
    creationTimestamp,
    resourceVersion,
    generation,
    uid,
    selfLink,
    ...metadata
  } = obj.metadata
  return { ...out, metadata }
}

function manifests(input) {
  if (typeof input !== 'string' || !input.trim())
    throw Error('Enter a YAML manifest.')
  const items = []
  for (const doc of parseAllDocuments(input, { prettyErrors: false })) {
    if (doc.errors[0]) throw Error('Invalid YAML. ' + doc.errors[0].message)
    const obj = doc.toJS()
    if (obj == null) continue
    if (obj.kind === 'List' && Array.isArray(obj.items))
      items.push(...obj.items)
    else items.push(obj)
  }
  if (!items.length) throw Error('Enter a YAML manifest.')
  for (const obj of items) {
    if (!obj?.apiVersion || !obj.kind || !obj.metadata?.name)
      throw Error('Each manifest needs apiVersion, kind and metadata.name.')
    segment(obj.metadata.name, 'resource name')
  }
  return items
}

async function destination(a, obj) {
  const descriptor = await type(a, obj.kind, obj.apiVersion)
  const name = obj.metadata.name
  let ns = ''
  if (descriptor.namespaced) {
    ns = obj.metadata.namespace || a.namespace
    if (ns && a.namespace && ns !== a.namespace)
      throw Error(
        'Manifest namespace ' +
          ns +
          ' differs from the selected namespace ' +
          a.namespace +
          '.',
      )
    if (!ns) {
      const config = await contexts(a.config)
      ns =
        config.contexts.find((c) => c.name === (a.context || config.current))
          ?.namespace || 'default'
    }
    obj.metadata.namespace = segment(ns, 'namespace')
  }
  const path = pathFor(descriptor, ns, name)
  return {
    path,
    target: { kind: descriptor.resource, namespace: ns, name },
    body: desired(obj),
    label: obj.kind + '/' + (ns ? ns + '/' : '') + name,
  }
}

function changes(live, next, label) {
  const yaml = (obj) =>
    obj ? stringify(desired(obj), { sortMapEntries: true, lineWidth: 0 }) : ''
  const before = yaml(live),
    after = yaml(next)
  if (before === after) return ''
  const chunks = diffLines(before, after, { timeout: 500 }) || [
    { removed: true, value: before },
    { added: true, value: after },
  ]
  const lines = ['--- ' + label + ' (live)', '+++ ' + label + ' (proposed)']
  for (const chunk of chunks) {
    const prefix = chunk.added ? '+ ' : chunk.removed ? '- ' : '  '
    const rows = chunk.value.replace(/\n$/, '').split('\n')
    if (!chunk.added && !chunk.removed && rows.length > 12)
      rows.splice(
        4,
        rows.length - 8,
        '⋯ ' + (rows.length - 8) + ' unchanged lines',
      )
    for (const row of rows) lines.push(prefix + row)
  }
  return lines.join('\n')
}

async function manifestTargets(a) {
  const targets = []
  for (const obj of manifests(a.yaml)) targets.push(await destination(a, obj))
  return targets
}

// Resolve the same targets as apply, including Lists, custom kinds and default
// namespaces. Only check existence once the panel has permission to read them.
async function manifestChecks(a) {
  const targets = await manifestTargets(a)
  const checks = []
  for (const { target, path } of targets) {
    if (!a.checkMissing) {
      checks.push({ ...target, verb: 'get' }, { ...target, verb: 'patch' })
      continue
    }
    try {
      await api(a, path)
    } catch (error) {
      if (error.statusCode !== 404) throw error
      // Kubernetes' PATCH handler authorizes the fallback create at this
      // named URL, unlike a POST to the resource collection.
      checks.push({ ...target, verb: 'create' })
    }
  }
  return checks
}

async function apply(a) {
  const preview = a.op === 'diff'
  const targets = await manifestTargets(a)
  const output = []
  for (const { path, body, label } of targets) {
    try {
      let live
      if (preview) {
        live = await api(a, path).catch((error) => {
          if (error.statusCode !== 404) throw error
        })
      }
      const query = '?fieldManager=keel' + (preview ? '&dryRun=All' : '')
      const next = await patch(a, path + query, body, 'apply-patch+yaml')
      output.push(preview ? changes(live, next, label) : label + ' applied')
    } catch (error) {
      if (preview || !output.length) throw error
      throw Error(
        output.join('\n') + '\nFailed to apply ' + label + '. ' + error.message,
      )
    }
  }
  return output.filter(Boolean).join('\n')
}

export async function cluster(a) {
  switch (a.op) {
    case 'contexts':
      return contexts(a.config)
    case 'resources':
      return resources(a)
    case 'namespaces':
      return (await list(a, 'namespaces')).map((obj) => obj.metadata.name)
    case 'stopWatch':
    case 'watch':
      return watch(a)
    case 'list':
      return list(a, a.kind, {
        ...selector(a),
        ...(a.fieldSelector ? { fieldSelector: a.fieldSelector } : {}),
      })
    case 'get':
      return api(a, await named(a))
    case 'yaml':
      return liveYaml(await api(a, await named(a)))
    case 'describe':
      return describe(a)
    case 'events':
      return events(a)
    case 'followLogs':
    case 'logs':
      return logs(a)
    case 'metrics':
      if (a.podName) {
        const path = pathFor(
          await type(a, 'pods.metrics.k8s.io'),
          a.namespace,
          segment(a.podName, 'pod name'),
        )
        return [await api(a, path)]
      }
      return list(a, 'pods.metrics.k8s.io', selector(a))
    case 'nodeMetrics':
      return list({ ...a, namespace: '' }, 'nodes.metrics.k8s.io')
    case 'revisions':
      return revisions(a)
    case 'manifestChecks':
      return manifestChecks(a)
    case 'diff':
    case 'apply':
      return apply(a)
    case 'delete':
      await api(a, await named(a), {
        method: 'DELETE',
        ...(a.uid
          ? {
              body: {
                kind: 'DeleteOptions',
                apiVersion: 'v1',
                preconditions: { uid: a.uid },
              },
            }
          : {}),
      })
      return 'Deletion requested for ' + a.name
    case 'scale': {
      const replicas = integer(a.replicas, 0, 'replica count')
      await patch(a, (await named(a)) + '/scale', {
        ...(a.uid ? { metadata: { uid: a.uid } } : {}),
        spec: { replicas },
      })
      return 'Requested ' + replicas + ' replicas for ' + a.name
    }
    case 'restart':
      await patch(a, await named(a), {
        ...(a.uid ? { metadata: { uid: a.uid } } : {}),
        spec: {
          template: {
            metadata: {
              annotations: {
                'kubectl.kubernetes.io/restartedAt': new Date().toISOString(),
              },
            },
          },
        },
      })
      return 'Restart requested for ' + a.name
    case 'rollback':
      return rollback(a)
    case 'runJob':
      return runJob(a)
    default:
      throw Error('Unknown Kubernetes operation.')
  }
}
