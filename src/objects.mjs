import { api, pathFor, resource } from './client.mjs'
import { cluster } from './cluster.mjs'
import { randomUUID } from 'node:crypto'

const named = ['context', 'namespace', 'kind', 'name']
const versioned = [...named, 'objectVersion']
const string = (description) => ({ type: 'string', description })
export const fields = {
  objectVersion: string('Exact metadata.resourceVersion from the last read.'),
  definitionVersion: string(
    'Exact CRD resourceVersion returned by objects.schema.',
  ),
  schedule: string('Cron schedule expression.'),
  suspend: { type: 'boolean', description: 'Suspend or resume execution.' },
  includeValues: {
    type: 'boolean',
    description:
      'Include raw values, including Secret material. Defaults to false.',
  },
  dataChanges: string(
    'JSON merge patch of data and/or binaryData. Use null to remove a key. Secret data and binaryData values must be base64.',
  ),
  schemaVersion: string(
    'Served version name of the CRD, e.g. v1. Defaults to its storage version.',
  ),
  fieldPath: string(
    'JSON Pointer, e.g. /spec/rules/0/name. Use /- to append to an array, or an existing index to replace or remove an item.',
  ),
  fieldJson: string('JSON-encoded field value. Quote strings as JSON strings.'),
  removeField: {
    type: 'boolean',
    description: 'Remove this optional field instead of setting it.',
  },
  preview: {
    type: 'boolean',
    description: 'Use Kubernetes server-side dry-run.',
  },
}
export const tools = [
  [
    'objects.scaling',
    'Inspect an HPA or a workload’s HPAs, current metrics and retained rescale events.',
    named,
  ],
  [
    'objects.jobs',
    'Inspect a Job and its retained pods, or a CronJob and its retained Jobs.',
    named,
    ['uid'],
  ],
  [
    'objects.schedule',
    'Change CronJob schedule or suspend/resume a Job or CronJob. Suspending a Job terminates its active pods.',
    versioned,
    ['schedule', 'suspend', 'uid'],
    true,
  ],
  [
    'objects.retry',
    'Start a new Job from a CronJob or a retained Job template. Returns its name.',
    named,
    ['jobName', 'uid', 'objectVersion'],
    true,
  ],
  [
    'objects.data',
    'Read ConfigMap or Secret keys, sizes and resource version. Omit values unless requested.',
    named,
    ['includeValues', 'uid'],
  ],
  [
    'objects.updateData',
    'Update individual ConfigMap or Secret keys with an optimistic concurrency check.',
    [...versioned, 'dataChanges'],
    ['preview', 'uid'],
    true,
  ],
  [
    'objects.schema',
    'Read a custom resource definition’s versioned schema, printer columns and selected instance fields.',
    named,
    ['schemaVersion', 'uid'],
  ],
  [
    'objects.updateField',
    'Set or remove a custom resource field, optionally previewing it against the API server.',
    [...versioned, 'fieldPath'],
    [
      'fieldJson',
      'removeField',
      'preview',
      'uid',
      'schemaVersion',
      'definitionVersion',
    ],
    true,
  ],
]

const get = (a) => cluster({ ...a, op: 'get' })
const list = (a, kind) =>
  cluster({
    ...a,
    op: 'list',
    kind,
    apiVersion: undefined,
    selector: undefined,
  })
const object = (v) => v && typeof v === 'object' && !Array.isArray(v)
const time = (e) =>
  e.series?.lastObservedTime ||
  e.lastTimestamp ||
  e.eventTime ||
  e.metadata.creationTimestamp
const controller = (obj, uid) =>
  obj.metadata.ownerReferences?.some(
    (o) => o.uid === uid && o.controller !== false,
  )
const newest = (a, b) => Date.parse(b.created) - Date.parse(a.created)

async function selected(a, group, kinds) {
  if (!a.name) throw Error('Select an object.')
  const d = await resource(a)
  if (!kinds.includes(d.kind) || d.apiVersion.split('/')[0] !== group)
    throw Error('Select a ' + kinds.join(' or ') + '.')
  const path = pathFor(d, a.namespace, a.name)
  const obj = await api(a, path)
  verifyIdentity(a, obj)
  return { path, obj }
}

function verifyIdentity(a, obj) {
  if (a.uid && a.uid !== obj.metadata.uid)
    throw Error(
      'This object was replaced. Reopen it to review the new resource.',
    )
}

function version(a, obj) {
  if (!a.objectVersion || obj.metadata.resourceVersion !== a.objectVersion)
    throw Error(
      'The object has changed. Reopen it to review the latest version.',
    )
}

function patch(a, path, body) {
  const query = '?fieldValidation=Strict' + (a.preview ? '&dryRun=All' : '')
  return api(a, path + query, {
    method: 'PATCH',
    body,
    headers: {
      'Content-Type': Array.isArray(body)
        ? 'application/json-patch+json'
        : 'application/merge-patch+json',
    },
  })
}

function metric(row) {
  const source = row[row.type.charAt(0).toLowerCase() + row.type.slice(1)] || {}
  const { name, metric, container, describedObject } = source
  return {
    type: row.type,
    name: metric?.name || name,
    ...(container && { container }),
    ...(metric?.selector && { selector: metric.selector }),
    ...(describedObject && { describedObject }),
  }
}

function metrics({ spec, status = {} }) {
  if (!spec.metrics && spec.targetCPUUtilizationPercentage != null)
    return [
      {
        name: 'cpu',
        type: 'Resource',
        target: {
          type: 'Utilization',
          averageUtilization: spec.targetCPUUtilizationPercentage,
        },
        current: { averageUtilization: status.currentCPUUtilizationPercentage },
      },
    ]
  const measurements = (status.currentMetrics || []).map((row) => ({
    id: metric(row),
    current: Object.values(row).find((v) => v?.current)?.current,
  }))
  // HPA reports can omit unavailable metrics. Never shift another reading into its slot.
  return (spec.metrics || []).map((row) => {
    const id = metric(row)
    const match = measurements.findIndex(
      (m) => JSON.stringify(m.id) === JSON.stringify(id),
    )
    const current = match < 0 ? null : measurements.splice(match, 1)[0].current
    return {
      ...id,
      target: Object.values(row).find((v) => v?.target)?.target,
      current,
    }
  })
}

async function scaling(a) {
  const d = await resource(a)
  if (!a.namespace || !a.name)
    throw Error('Select a namespaced workload or autoscaler.')
  const hpas =
    d.resource === 'horizontalpodautoscalers.autoscaling'
      ? [await get(a)]
      : (await list(a, 'horizontalpodautoscalers.autoscaling')).filter((h) => {
          const ref = h.spec.scaleTargetRef
          const group = (v) => (v?.includes('/') ? v.split('/')[0] : '')
          return (
            ref.name === a.name &&
            ref.kind === d.kind &&
            (!ref.apiVersion || group(ref.apiVersion) === group(d.apiVersion))
          )
        })
  return Promise.all(
    hpas.map(async (h) => {
      const { spec, status = {}, metadata: m } = h
      const row = {
        name: m.name,
        target: spec.scaleTargetRef,
        min: spec.minReplicas ?? 1,
        max: spec.maxReplicas,
        current: status.currentReplicas,
        desired: status.desiredReplicas,
        lastScaleTime: status.lastScaleTime,
        metrics: metrics(h),
        conditions: status.conditions || [],
        history: [],
      }
      try {
        const events = await cluster({ ...a, op: 'events', uid: m.uid })
        row.history = events
          .filter((e) => /rescale/i.test(e.reason))
          .map((e) => ({
            time: time(e),
            reason: e.reason,
            count: e.series?.count || e.count || 1,
            message: e.message || e.note,
          }))
      } catch (e) {
        row.historyError = e.message
      }
      return row
    }),
  )
}

function runSummary({ kind, metadata: m, status: s = {}, spec }) {
  const terminal = s.conditions?.find(
    (c) => ['Complete', 'Failed'].includes(c.type) && c.status === 'True',
  )
  const state =
    kind === 'Pod'
      ? s.phase
      : terminal?.type ||
        (spec.suspend ? 'Suspended' : s.active ? 'Active' : 'Pending')
  const exits = (s.containerStatuses || [])
    .map((c) => c.state?.terminated?.finishedAt)
    .filter(Boolean)
    .sort()
  return {
    kind,
    name: m.name,
    uid: m.uid,
    objectVersion: m.resourceVersion,
    state,
    created: m.creationTimestamp,
    started: s.startTime,
    ended: s.completionTime || terminal?.lastTransitionTime || exits.at(-1),
    succeeded: s.succeeded,
    failed: s.failed,
    active: s.active,
    reason: terminal?.message || terminal?.reason || s.reason,
    scheduleTime:
      m.annotations?.['batch.kubernetes.io/cronjob-scheduled-timestamp'],
  }
}

const jobSource = (a) => selected(a, 'batch', ['Job', 'CronJob'])
async function jobs(a) {
  const { obj } = await jobSource(a)
  const { metadata: m, spec, status = {}, kind } = obj
  const cron = kind === 'CronJob'
  const result = {
    kind,
    objectVersion: m.resourceVersion,
    uid: m.uid,
    suspended: !!spec.suspend,
    schedule: spec.schedule,
    timeZone: spec.timeZone,
    concurrency: spec.concurrencyPolicy,
    lastSchedule: status.lastScheduleTime,
    lastSuccess: status.lastSuccessfulTime,
    active: cron ? status.active?.length || 0 : status.active || 0,
    run: cron ? undefined : runSummary(obj),
    history: [],
  }
  try {
    const rows = await list(a, cron ? 'jobs.batch' : 'pods')
    result.history = rows
      .filter((r) => controller(r, m.uid))
      .map(runSummary)
      .sort(newest)
  } catch (e) {
    result.historyError = e.message
  }
  return result
}

async function schedule(a) {
  const { obj, path } = await jobSource(a)
  version(a, obj)
  const spec = {}
  if (typeof a.suspend === 'boolean') spec.suspend = a.suspend
  if (a.schedule != null) {
    if (obj.kind !== 'CronJob' || !a.schedule.trim())
      throw Error('Provide a CronJob schedule.')
    spec.schedule = a.schedule.trim()
  }
  if (!Object.keys(spec).length)
    throw Error('Provide a schedule or suspension state.')
  await patch(a, path, {
    metadata: { resourceVersion: a.objectVersion },
    spec,
  })
  return obj.kind + ' updated'
}

async function retry(a) {
  const { obj } = await jobSource(a)
  if (a.objectVersion != null) version(a, obj)
  const jobName =
    a.jobName ||
    a.name.slice(0, 48).replace(/[-.]+$/, '') + '-' + randomUUID().slice(0, 8)
  const cron = obj.kind === 'CronJob'
  const template = cron ? obj.spec.jobTemplate : obj
  const spec = structuredClone(template.spec)
  // A new Job needs its own selector, even when the source used manual selection.
  delete spec.selector
  delete spec.manualSelector
  spec.suspend = false
  const generated = [
    'controller-uid',
    'job-name',
    'batch.kubernetes.io/controller-uid',
    'batch.kubernetes.io/job-name',
  ]
  const clean = (labels) =>
    Object.fromEntries(
      Object.entries(labels || {}).filter(([key]) => !generated.includes(key)),
    )
  if (spec.template.metadata?.labels)
    spec.template.metadata.labels = clean(spec.template.metadata.labels)
  const owner = cron
    ? {
        apiVersion: obj.apiVersion,
        kind: 'CronJob',
        name: a.name,
        uid: obj.metadata.uid,
        controller: true,
      }
    : obj.metadata.ownerReferences?.find(
        (o) => o.kind === 'CronJob' && o.controller,
      )
  const metadata = {
    namespace: a.namespace,
    name: jobName,
    labels: clean(template.metadata?.labels),
    ...(owner && {
      ownerReferences: [owner],
      annotations: {
        ...(cron ? template.metadata?.annotations : {}),
        'cronjob.kubernetes.io/instantiate': 'manual',
      },
    }),
  }
  const d = await resource({
    ...a,
    kind: 'jobs.batch',
    apiVersion: 'batch/v1',
  })
  const result = await api(a, pathFor(d, a.namespace), {
    method: 'POST',
    body: { apiVersion: 'batch/v1', kind: 'Job', metadata, spec },
  })
  return { name: result.metadata.name, uid: result.metadata.uid }
}

function json(text) {
  try {
    return JSON.parse(text)
  } catch {
    throw Error('Enter a valid JSON value.')
  }
}

async function data(a) {
  const { obj, path } = await selected(a, 'v1', ['ConfigMap', 'Secret'])
  const secret = obj.kind === 'Secret'
  if (a.op === 'objects.data') {
    const entries = []
    for (const group of ['data', 'binaryData']) {
      const binary = secret || group === 'binaryData'
      for (const [key, value] of Object.entries(obj[group] || {}))
        entries.push({
          key,
          group,
          bytes: Buffer.byteLength(value, binary ? 'base64' : 'utf8'),
          ...(a.includeValues === true && { value }),
        })
    }
    return {
      kind: obj.kind,
      uid: obj.metadata.uid,
      type: obj.type,
      immutable: !!obj.immutable,
      objectVersion: obj.metadata.resourceVersion,
      entries,
    }
  }
  version(a, obj)
  if (obj.immutable) throw Error(obj.kind + ' data is immutable.')
  const updates = json(a.dataChanges)
  if (!object(updates) || !Object.keys(updates).length)
    throw Error('Provide a data patch.')
  const groups = secret ? ['data'] : ['data', 'binaryData']
  for (const [group, map] of Object.entries(updates)) {
    if (!groups.includes(group) || !object(map))
      throw Error('Invalid data group.')
    for (const [key, value] of Object.entries(map)) {
      if (
        !/^[A-Za-z0-9._-]{1,253}$/.test(key) ||
        key === '.' ||
        key.startsWith('..')
      )
        throw Error('Invalid data key.')
      if (value === null) continue
      if (typeof value !== 'string')
        throw Error('Values must be strings or null.')
      if (
        (secret || group === 'binaryData') &&
        Buffer.from(value, 'base64').toString('base64') !== value
      )
        throw Error('Enter valid base64 data.')
    }
  }
  try {
    await patch(a, path, {
      metadata: { resourceVersion: a.objectVersion },
      ...updates,
    })
  } catch (e) {
    if (!secret) throw e
    // A validation error can echo the entire request, including Secret values.
    throw Error(
      'Secret update failed' +
        (e.statusCode ? ' (HTTP ' + e.statusCode + ')' : '') +
        '. Check the latest version and key format.',
    )
  }
  return a.preview ? 'Keys validated' : obj.kind + ' updated'
}

const definitionKind = 'customresourcedefinitions.apiextensions.k8s.io'
const omitted = ['apiVersion', 'kind', 'metadata']
async function printerColumns(a, path, obj, columns) {
  if (!columns.length) return []
  // Ask the server to evaluate JSONPath. Conditions and escaped keys are
  // common in CRDs, and client-side dot splitting would silently misread them.
  let table
  try {
    table = await api(a, path + '?includeObject=Metadata', {
      headers: {
        Accept: 'application/json;as=Table;g=meta.k8s.io;v=v1',
      },
    })
  } catch {
    // Aggregated APIs can decline the Table representation.
  }
  const row = table?.rows?.[0]
  const matches =
    !row?.object?.metadata?.resourceVersion ||
    row.object.metadata.resourceVersion === obj.metadata.resourceVersion
  return columns.map((column) => {
    const i = table?.columnDefinitions?.findIndex((c) => c.name === column.name)
    const value = matches && i >= 0 ? row?.cells?.[i] : undefined
    if (value !== undefined) return { ...column, value }
    if (!/^(?:\.[a-zA-Z_][\w-]*)+$/.test(column.jsonPath)) return column
    return {
      ...column,
      value: column.jsonPath
        .slice(1)
        .split('.')
        .reduce((v, k) => v?.[k], obj),
    }
  })
}
async function schema(a) {
  if (!a.name) throw Error('Select a custom resource or definition.')
  const d = await resource(a)
  const definition = d.resource === definitionKind
  if (!definition && !d.resource.includes('.'))
    throw Error('Select a custom resource.')
  const name = definition ? a.name : d.resource
  const crd = await get({
    ...a,
    kind: definitionKind,
    apiVersion: undefined,
    namespace: '',
    name,
  })
  if (definition) verifyIdentity(a, crd)
  if (
    a.definitionVersion &&
    a.definitionVersion !== crd.metadata?.resourceVersion
  )
    throw Error(
      'The custom resource definition has changed. Reopen the field to review its schema.',
    )
  const versions = crd.spec.versions.filter((v) => v.served)
  const v = definition
    ? a.schemaVersion
      ? versions.find((v) => v.name === a.schemaVersion)
      : versions.find((v) => v.storage) || versions[0]
    : versions.find((v) => v.name === d.apiVersion.split('/')[1])
  if (!v) throw Error('No served schema for the selected version.')
  if (!definition && a.schemaVersion && a.schemaVersion !== v.name)
    throw Error('The selected API version has changed. Reopen the field.')
  const result = {
    resource: name,
    definitionVersion: crd.metadata?.resourceVersion,
    kind: crd.spec.names.kind,
    apiVersion: crd.spec.group + '/' + v.name,
    versions: versions.map((x) => x.name),
    namespaced: crd.spec.scope === 'Namespaced',
    schema: v.schema?.openAPIV3Schema || {},
    columns: v.additionalPrinterColumns || [],
    definition,
  }
  if (definition) {
    if (a.op === 'objects.updateField')
      throw Error('Select a custom resource instance to edit.')
    return result
  }
  const path = pathFor(d, a.namespace, a.name)
  const obj = await api(a, path)
  verifyIdentity(a, obj)
  result.uid = obj.metadata.uid
  result.objectVersion = obj.metadata.resourceVersion
  result.values = Object.fromEntries(
    Object.entries(obj).filter(([key]) => !omitted.includes(key)),
  )
  if (a.op === 'objects.schema') {
    result.columns = await printerColumns(a, path, obj, result.columns)
    return result
  }
  version(a, obj)
  if (!a.fieldPath?.startsWith('/') || /~(?![01])/.test(a.fieldPath))
    throw Error('Provide a valid JSON Pointer.')
  const tokens = a.fieldPath
    .slice(1)
    .split('/')
    .map((s) => s.replaceAll('~1', '/').replaceAll('~0', '~'))
  if (omitted.includes(tokens[0]) || tokens[0] === 'status')
    throw Error('Select a writable custom field.')
  let parent = obj
  let field = result.schema
  let operation = a.removeField ? 'remove' : 'add'
  for (const [i, token] of tokens.entries()) {
    const last = i === tokens.length - 1
    if (Array.isArray(parent)) {
      // JSON Patch "add" at a numeric index inserts and shifts other items.
      // Only /- appends. Explicit indices identify existing values.
      if (token === '-' && last && !a.removeField) break
      if (!/^(0|[1-9]\d*)$/.test(token) || Number(token) >= parent.length)
        throw Error('Select an existing array index, or use /- to append.')
      if (last && !a.removeField) operation = 'replace'
      field = field?.items
    } else {
      if (!object(parent) || (!last && !Object.hasOwn(parent, token)))
        throw Error('Create the parent object first.')
      if (last && a.removeField && field?.required?.includes(token))
        throw Error('Cannot remove a required field.')
      field = Object.hasOwn(field?.properties || {}, token)
        ? field.properties[token]
        : field?.additionalProperties
    }
    if (field?.readOnly) throw Error('Select a writable custom field.')
    if (!last) parent = parent[token]
  }
  const edit = {
    op: operation,
    path: a.fieldPath,
    ...(!a.removeField && { value: json(a.fieldJson) }),
  }
  const response = await patch(a, path, [
    { op: 'test', path: '/metadata/resourceVersion', value: a.objectVersion },
    edit,
  ])
  return {
    name: response.metadata.name,
    objectVersion: response.metadata.resourceVersion,
    preview: !!a.preview,
  }
}

export async function objects(a) {
  switch (a.op) {
    case 'objects.scaling':
      return scaling(a)
    case 'objects.jobs':
      return jobs(a)
    case 'objects.schedule':
      return schedule(a)
    case 'objects.retry':
      return retry(a)
    case 'objects.data':
    case 'objects.updateData':
      return data(a)
    case 'objects.schema':
    case 'objects.updateField':
      return schema(a)
    default:
      throw Error('Unknown object action.')
  }
}
