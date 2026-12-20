import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  ChevronRight,
  Clipboard,
  Eye,
  EyeOff,
  FileKey2,
  LoaderCircle,
  Pause,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import Wave from './Wave.jsx'
import { Permit, need, usePermission, checking } from './Permissions.jsx'
import './Objects.css'

const stamp = (v) => (v ? new Date(v).toLocaleString() : '—')
const encodePath = (path) =>
  '/' + path.map((p) => p.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')
const message = (e) => e?.message || String(e)
const showValue = (v) =>
  v == null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v)
const hpa = 'horizontalpodautoscalers.autoscaling'
const definitions = 'customresourcedefinitions.apiextensions.k8s.io'

export function objectRead(mode, { kind, namespace, name }) {
  if (mode === 'scaling' && kind !== hpa) return [need('list', hpa, namespace)]
  const get = need('get', kind, namespace, name)
  if (mode === 'schema' && kind !== definitions)
    return [need('get', definitions, '', kind), get]
  return [get]
}
function editChecks(scope, mode) {
  return [
    ...objectRead(mode, scope),
    need('patch', scope.kind, scope.namespace, scope.name),
  ]
}

const icon = 16
function Icon({ label, icon: Glyph, checks, lazy, ...props }) {
  const button = (
    <button type="button" title={label} aria-label={label} {...props}>
      <Glyph size={icon} />
    </button>
  )
  return checks ? (
    <Permit checks={checks} lazy={lazy}>
      {button}
    </Permit>
  ) : (
    button
  )
}

function Filter({ value, onChange, placeholder }) {
  return (
    <label className="ko-filter">
      <Search size={15} />
      <input
        type="search"
        aria-label={placeholder}
        placeholder={placeholder}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      />
    </label>
  )
}

function Stats({ facts }) {
  return (
    <dl className="ko-stats">
      {facts.map(([key, value]) => (
        <div key={key}>
          <dt>{key}</dt>
          <dd>{value ?? '—'}</dd>
        </div>
      ))}
    </dl>
  )
}

function Empty({ children }) {
  return <div className="ko-empty">{children}</div>
}

// A native child dialog preserves scroll and focus on the underlying resource.
function Editor({
  title,
  checks,
  close,
  save,
  button,
  children,
  danger,
  disabled,
  scope,
  readOnly,
  back,
  large,
}) {
  const blocked = usePermission(checks)
  const ref = useRef(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const scroll = useRef(0)
  useLayoutEffect(() => {
    setError('')
    const pane = ref.current.querySelector('fieldset')
    pane.scrollTop = back ? 0 : scroll.current
    if (back)
      ref.current.querySelector('[data-back]')?.focus({ preventScroll: true })
  }, [title])
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    el.querySelector('[data-first]')?.focus()
    return () => el.close()
  }, [])
  async function submit(e) {
    e.preventDefault()
    if (busy || disabled || readOnly || blocked) return
    if (!back) scroll.current = ref.current.querySelector('fieldset').scrollTop
    setBusy(true)
    setError('')
    try {
      if ((await save()) !== false) close()
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <dialog
      className={large ? 'ko-dialog ko-large' : 'ko-dialog'}
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!busy) (back || close)()
      }}
    >
      <form onSubmit={submit} onInput={() => setError('')}>
        <div className="ko-bar">
          <h2>{title}</h2>
          <span className="grow" />
          <Icon icon={X} label="Close editor" disabled={busy} onClick={close} />
        </div>
        <small className="ko-context">
          {[scope.context, scope.namespace, scope.name]
            .filter(Boolean)
            .join(' / ')}
        </small>
        <fieldset disabled={busy}>{children}</fieldset>
        <div className="ko-bar">
          <span className="grow" />
          <button type="button" onClick={close} disabled={busy}>
            {readOnly ? 'Done' : 'Cancel'}
          </button>
          {!readOnly && (
            <Permit checks={checks}>
              <button
                className={danger ? 'destructive' : 'primary'}
                disabled={busy || disabled}
              >
                {busy && <LoaderCircle className="ko-spin" size={icon} />}
                {button}
              </button>
            </Permit>
          )}
        </div>
        {error && (
          <div role="alert" className="ko-alert">
            <span className="grow">{error}</span>
            <Icon icon={X} label="Dismiss error" onClick={() => setError('')} />
          </div>
        )}
      </form>
    </dialog>
  )
}

function metricText(value, target) {
  if (!value) return '—'
  if (target?.type === 'Utilization')
    return value.averageUtilization != null
      ? value.averageUtilization + '%'
      : '—'
  const current =
    target?.type === 'AverageValue' ? value.averageValue : value.value
  return current ?? '—'
}

function Scaling({ result, scope, openResource, resources = [] }) {
  if (!result.length) return <Empty>No autoscaler targets this workload.</Empty>
  return result.map((h) => {
    const target =
      resources.find(
        (r) => r.kind === h.target.kind && r.apiVersion === h.target.apiVersion,
      ) || resources.find((r) => r.kind === h.target.kind)
    return (
      <section key={h.name} className="ko-part">
        <div className="ko-bar">
          <Permit checks={need('list', hpa, scope.namespace)}>
            <button
              className="ko-link"
              onClick={() => openResource(hpa, h.name, scope.namespace)}
            >
              {h.name}
              <ArrowUpRight size={icon} />
            </button>
          </Permit>
          <span className="grow" />
          <Permit
            checks={
              target &&
              need(
                'list',
                target.resource,
                target.namespaced === false ? '' : scope.namespace,
              )
            }
          >
            <button
              className="ko-link"
              disabled={!target}
              title={!target ? 'The target API was not discovered.' : undefined}
              onClick={() =>
                openResource(target.resource, h.target.name, scope.namespace)
              }
            >
              {h.target.kind} / {h.target.name}
              <ArrowUpRight size={icon} />
            </button>
          </Permit>
        </div>
        <Stats
          facts={[
            ['Current', h.current],
            ['Desired', h.desired],
            ['Range', h.min + ' – ' + h.max],
            ['Last scale', stamp(h.lastScaleTime)],
          ]}
        />
        <h3>Metric targets</h3>
        {h.metrics.length ? (
          h.metrics.map((m, i) => {
            const percent =
              m.target?.type === 'Utilization' &&
              m.current?.averageUtilization != null &&
              m.target.averageUtilization > 0
                ? (m.current.averageUtilization / m.target.averageUtilization) *
                  100
                : null
            return (
              <div key={i} className="ko-metric">
                <div className="ko-bar">
                  <div className="grow">
                    <strong>{m.name}</strong>
                    <small>
                      {[
                        m.type,
                        m.container,
                        m.describedObject?.name,
                        m.target?.type,
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </small>
                  </div>
                  <strong className={percent > 100 ? 'gold' : 'blue'}>
                    {metricText(m.current, m.target)}
                  </strong>
                  <span className="mut">
                    {' '}
                    / {metricText(m.target, m.target)}
                  </span>
                </div>
                {percent != null && (
                  <div className="ko-track">
                    <i
                      style={{
                        width: Math.min(100, percent) + '%',
                        background:
                          percent > 100 ? 'var(--gold)' : 'var(--blue)',
                      }}
                    />
                  </div>
                )}
                {m.selector && (
                  <small className="code">{JSON.stringify(m.selector)}</small>
                )}
              </div>
            )
          })
        ) : (
          <small>No metric targets reported.</small>
        )}
        {h.conditions.map((c) => (
          <div className="ko-condition" key={c.type}>
            <strong>
              {c.type} · {c.status}
            </strong>
            <small>{c.message || c.reason}</small>
          </div>
        ))}
        <h3>Retained scaling events</h3>
        {h.history.length ? (
          h.history.map((e, i) => (
            <div key={i} className="ko-line">
              <i
                className={
                  'dot ' + (e.reason === 'SuccessfulRescale' ? 'green' : 'gold')
                }
              />
              <div>
                <strong>
                  {e.reason}
                  {e.count > 1 ? ' × ' + e.count : ''}
                </strong>
                <p>{e.message}</p>
                <small>{stamp(e.time)}</small>
              </div>
            </div>
          ))
        ) : (
          <small>{h.historyError || 'No rescale events returned.'}</small>
        )}
      </section>
    )
  })
}

function Jobs({ result: r, scope, call, openResource, done, publish }) {
  const [edit, setEdit] = useState(null)
  const [schedule, setSchedule] = useState(r.schedule || '')
  const cron = r.kind === 'CronJob'
  const scheduleChecks = editChecks(scope, 'jobs')
  const retryChecks = (source) => [
    need(
      'get',
      source?.kind || scope.kind,
      scope.namespace,
      source?.name || scope.name,
    ),
    need('create', 'jobs.batch', scope.namespace),
  ]
  const browseJobs = usePermission(
    !cron && need('list', 'jobs.batch', scope.namespace),
  )
  const toggle = r.suspended ? 'Resume' : 'Suspend'
  function open(action, row) {
    setSchedule(r.schedule || '')
    // The action and its source are one snapshot. A later read may flip suspend.
    const source = row || r
    setEdit({
      action,
      source,
      cron,
      target: {
        uid: source.uid,
        objectVersion: source.objectVersion,
        ...(row && { name: row.name, kind: 'jobs.batch' }),
      },
    })
  }
  const action = edit?.action
  useEffect(() => {
    publish?.({
      kind: edit?.target.kind || scope.kind,
      name: edit?.target.name || scope.name,
      uid: edit?.target.uid || r.uid,
      namespace: scope.namespace,
      view: 'Job history',
    })
  }, [publish, edit, scope.kind, scope.name, scope.namespace, r.uid])
  const scheduling = action === 'Suspend' || action === 'Resume'
  async function save() {
    const { source, target } = edit
    if (action === 'Schedule' || scheduling) {
      await call({
        op: 'objects.schedule',
        ...target,
        ...(scheduling ? { suspend: action === 'Suspend' } : { schedule }),
      })
      done(
        action === 'Schedule' ? 'Schedule updated' : source.kind + ' updated',
      )
      return
    }
    if (action !== 'Retry' && action !== 'Run now')
      throw Error('Choose a Job action.')
    const created = await call({ op: 'objects.retry', ...target })
    done('Job ' + created.name + ' created')
    if (!edit.cron && !browseJobs)
      openResource('jobs.batch', created.name, scope.namespace)
  }
  return (
    <section className="ko-part">
      {cron ? (
        <>
          <div className="ko-bar">
            <div className="grow">
              <strong className="code">{r.schedule}</strong>
              <small>
                {r.timeZone || 'Controller time zone'} ·{' '}
                {r.suspended ? 'Suspended' : 'Scheduled'}
              </small>
            </div>
            <Icon
              icon={Pencil}
              label="Edit schedule"
              checks={scheduleChecks}
              onClick={() => open('Schedule')}
            />
          </div>
          <Stats
            facts={[
              ['Active', r.active],
              ['Concurrency', r.concurrency],
              ['Last scheduled', stamp(r.lastSchedule)],
              ['Last successful', stamp(r.lastSuccess)],
            ]}
          />
        </>
      ) : (
        <>
          <Stats
            facts={[
              ['State', r.run.state],
              ['Active', r.active],
              ['Succeeded', r.run.succeeded ?? 0],
              ['Failed', r.run.failed ?? 0],
            ]}
          />
          <small>
            {stamp(r.run.started || r.run.created)}
            {r.run.ended ? ' – ' + stamp(r.run.ended) : ''}
          </small>
          {r.run.reason && <p>{r.run.reason}</p>}
        </>
      )}
      <div className="ko-bar">
        <Permit checks={retryChecks()}>
          <button
            className="primary"
            onClick={() => open(cron ? 'Run now' : 'Retry')}
          >
            <Play size={icon} />
            {cron ? 'Run now' : 'Retry'}
          </button>
        </Permit>
        {(!r.run || !['Complete', 'Failed'].includes(r.run.state)) && (
          <Permit checks={scheduleChecks}>
            <button onClick={() => open(toggle)}>
              {r.suspended ? <Play size={icon} /> : <Pause size={icon} />}
              {toggle}
            </button>
          </Permit>
        )}
      </div>
      <h3>
        {cron ? 'Retained Jobs' : 'Pod attempts'} · {r.history.length}
      </h3>
      {r.history.length ? (
        r.history.map((row) => (
          <div key={row.uid} className="ko-run">
            <Permit
              checks={need(
                'list',
                cron ? 'jobs.batch' : 'pods',
                scope.namespace,
              )}
            >
              <button
                className="ko-open"
                onClick={() =>
                  openResource(
                    cron ? 'jobs.batch' : 'pods',
                    row.name,
                    scope.namespace,
                  )
                }
              >
                <i
                  className={
                    'dot ' +
                    (['Complete', 'Succeeded'].includes(row.state)
                      ? 'green'
                      : row.state === 'Failed'
                        ? 'red'
                        : 'blue')
                  }
                />
                <span className="grow">
                  <strong>{row.name}</strong>
                  <small>
                    {row.state} · {stamp(row.started || row.created)}
                    {row.ended ? ' – ' + stamp(row.ended) : ''}
                  </small>
                  {row.scheduleTime && (
                    <small>Scheduled for {stamp(row.scheduleTime)}</small>
                  )}
                  {row.reason && <small>{row.reason}</small>}
                </span>
                <ChevronRight size={icon} />
              </button>
            </Permit>
            {cron && (
              <Icon
                icon={RefreshCw}
                lazy={r.history.length > 20}
                label={'Retry ' + row.name}
                checks={retryChecks({ kind: 'jobs.batch', name: row.name })}
                onClick={() => open('Retry', row)}
              />
            )}
          </div>
        ))
      ) : (
        <small>{r.historyError || 'No retained executions returned.'}</small>
      )}
      {edit && (
        <Editor
          checks={
            scheduling || action === 'Schedule'
              ? scheduleChecks
              : retryChecks(edit.target)
          }
          scope={
            edit.target.name ? { ...scope, name: edit.target.name } : scope
          }
          title={action === 'Schedule' ? 'Edit schedule' : action}
          button={action === 'Schedule' ? 'Save schedule' : action}
          save={save}
          close={() => setEdit(null)}
          danger={action === 'Suspend'}
          disabled={
            action === 'Schedule' &&
            (!schedule.trim() || schedule.trim() === edit.source.schedule)
          }
        >
          {action === 'Schedule' ? (
            <label>
              Cron expression
              <input
                data-first
                value={schedule}
                onChange={(e) => setSchedule(e.target.value)}
              />
              <small>{edit.source.timeZone || 'Controller time zone'}</small>
            </label>
          ) : scheduling ? (
            <p>
              {edit.source.kind === 'CronJob'
                ? action === 'Resume'
                  ? 'Resuming can start a missed execution immediately.'
                  : 'Future executions will pause. Running Jobs continue.'
                : action === 'Resume'
                  ? 'Resuming allows the Job controller to create pods again.'
                  : 'Suspending this Job terminates its active pods.'}
            </p>
          ) : (
            <p>
              Create a new Job using the template from{' '}
              <strong>{edit.target.name || scope.name}</strong>? Existing runs
              will continue.
            </p>
          )}
        </Editor>
      )}
    </section>
  )
}

function asText(raw) {
  const bytes = Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))
  if (bytes.includes(0))
    throw Error('This value is binary. Edit its base64 form.')
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
      bytes,
    )
  } catch {
    throw Error('This value is binary. Edit its base64 form.')
  }
}
function asBase64(text) {
  const bytes = new TextEncoder().encode(text)
  let out = ''
  for (let i = 0; i < bytes.length; i += 8192)
    out += String.fromCharCode(...bytes.subarray(i, i + 8192))
  return btoa(out)
}

function KeyEditor({ entry, result, scope, close, call, done }) {
  const secret = result.kind === 'Secret'
  const checks = editChecks(scope, 'data')
  const blocked = usePermission(checks)
  const readOnly = result.immutable || !!blocked
  const [key, setKey] = useState(entry?.key || '')
  const [group, setGroup] = useState(entry?.group || 'data')
  const [reveal, setReveal] = useState(!secret || !entry)
  const [remove, setRemove] = useState(false)
  const [format, setFormat] = useState(() => {
    if (entry?.group === 'binaryData') return 'base64'
    if (secret && entry) {
      try {
        asText(entry.value)
      } catch {
        return 'base64'
      }
    }
    return 'text'
  })
  const [value, setValue] = useState(() =>
    secret && entry && format === 'text'
      ? asText(entry.value)
      : entry?.value || '',
  )
  const [tip, setTip] = useState('')
  function change(next) {
    try {
      if (next !== format)
        setValue(next === 'text' ? asText(value) : asBase64(value))
      setFormat(next)
      if (!secret) setGroup(next === 'text' ? 'data' : 'binaryData')
      setTip('')
    } catch (e) {
      setTip(message(e))
    }
  }
  async function save() {
    const patch = {}
    if (entry && (remove || entry.key !== key || entry.group !== group))
      patch[entry.group] = { [entry.key]: null }
    if (!remove) {
      if (result.entries.some((x) => x !== entry && x.key === key))
        throw Error('This key already exists.')
      patch[group] = {
        ...patch[group],
        [key]: secret && format === 'text' ? asBase64(value) : value,
      }
    }
    await call({
      op: 'objects.updateData',
      uid: result.uid,
      objectVersion: result.objectVersion,
      dataChanges: JSON.stringify(patch),
    })
    done(remove ? 'Key removed' : 'Key saved')
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setTip('Copied to clipboard')
    } catch {
      setTip('Clipboard unavailable. Select text to copy.')
    }
  }
  return (
    <Editor
      scope={scope}
      checks={checks}
      close={close}
      save={save}
      readOnly={result.immutable}
      disabled={!remove && (!key || (!reveal && key === entry?.key))}
      title={
        readOnly
          ? 'View key'
          : remove
            ? 'Remove key'
            : entry
              ? 'Edit key'
              : 'Add key'
      }
      button={remove ? 'Remove key' : 'Save key'}
      danger={remove}
      back={remove ? () => setRemove(false) : undefined}
    >
      {remove ? (
        <>
          <p>
            Remove <strong>{entry.key}</strong> from {result.kind}?
          </p>
          <button type="button" data-back onClick={() => setRemove(false)}>
            Keep editing
          </button>
        </>
      ) : (
        <>
          <label>
            Key
            <input
              readOnly={readOnly}
              data-first={!entry || undefined}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              spellCheck={false}
            />
          </label>
          <div className="ko-bar">
            <select
              aria-label="Value encoding"
              value={format}
              onChange={(e) => change(e.target.value)}
              disabled={!reveal}
            >
              <option value="text">UTF-8</option>
              <option value="base64">Base64</option>
            </select>
            <span className="grow" />
            {secret && (
              <Icon
                label={reveal ? 'Hide value' : 'Reveal value'}
                icon={reveal ? EyeOff : Eye}
                onClick={() => setReveal(!reveal)}
              />
            )}
            <Icon
              icon={Clipboard}
              label="Copy value"
              disabled={!reveal}
              onClick={copy}
            />
            {entry && !result.immutable && (
              <Icon
                icon={Trash2}
                checks={checks}
                label="Remove key"
                className="danger"
                onClick={() => setRemove(true)}
              />
            )}
          </div>
          <textarea
            readOnly={readOnly}
            aria-label="Value"
            spellCheck={false}
            value={reveal ? value : ''}
            placeholder={!reveal ? 'Value hidden' : 'Empty value'}
            disabled={!reveal}
            onChange={(e) => setValue(e.target.value)}
          />
          <small className="ko-tip" role="status">
            {tip ||
              (!secret && group === 'binaryData'
                ? 'Stored in binaryData'
                : secret
                  ? 'Stored as base64'
                  : 'Stored in data')}
          </small>
        </>
      )}
    </Editor>
  )
}

function Data(props) {
  const { result: r } = props
  const [q, setQ] = useState('')
  const [editing, setEditing] = useState(null)
  const rows = r.entries.filter((x) =>
    x.key.toLowerCase().includes(q.toLowerCase()),
  )
  return (
    <section className="ko-part">
      <div className="ko-bar">
        <Filter value={q} onChange={setQ} placeholder="Filter keys" />
        <Permit checks={editChecks(props.scope, 'data')}>
          <button
            className="primary"
            disabled={r.immutable}
            title={r.immutable ? 'This object is immutable.' : undefined}
            onClick={() => setEditing({ result: r })}
          >
            <Plus size={icon} />
            Add key
          </button>
        </Permit>
      </div>
      <small>
        {r.type || r.kind} · {r.entries.length} keys
        {r.immutable ? ' · Immutable' : ''}
      </small>
      {rows.length ? (
        rows.map((entry) => (
          <button
            className="ko-open"
            key={entry.key}
            onClick={() => setEditing({ entry, result: r })}
          >
            <FileKey2 size={icon} className="blue" />
            <span className="grow">
              <strong>{entry.key}</strong>
              <small>
                {entry.group} · {entry.bytes.toLocaleString()} B
              </small>
            </span>
            <ChevronRight size={icon} />
          </button>
        ))
      ) : (
        <Empty>{q ? 'No matching keys' : 'No keys yet'}</Empty>
      )}
      {editing && (
        <KeyEditor {...props} {...editing} close={() => setEditing(null)} />
      )}
    </section>
  )
}

// Only materialize required properties on a new object. Optional defaults are
// left to the API server until the user explicitly adds that field.
const has = (obj, key) => obj != null && Object.hasOwn(obj, key)
const childSchema = (s, key) =>
  has(s.properties, key)
    ? s.properties[key]
    : typeof s.additionalProperties === 'object'
      ? s.additionalProperties
      : {}
const fieldType = (s, value) =>
  s['x-kubernetes-int-or-string']
    ? typeof value === 'number'
      ? 'integer'
      : 'string'
    : s.type ||
      (s.properties || s.additionalProperties
        ? 'object'
        : s.items || Array.isArray(value)
          ? 'array'
          : typeof value)
const pretty = (v) => JSON.stringify(v, null, 2)
function initialValue(s) {
  if (s.default !== undefined) return s.default
  if (s.enum?.length) return s.enum[0]
  switch (fieldType(s)) {
    case 'object':
      return Object.fromEntries(
        (s.required || []).map((k) => [k, initialValue(childSchema(s, k))]),
      )
    case 'array':
      return []
    case 'boolean':
      return false
    default:
      return ''
  }
}
function validateValue(s, v, label) {
  if (v === null && s.nullable) return
  if (s.enum && !s.enum.some((choice) => pretty(choice) === pretty(v)))
    throw Error(label + ' needs one of the listed values.')
  const type = fieldType(s, v)
  if (type === 'number' || type === 'integer') {
    if (!Number.isFinite(v) || (type === 'integer' && !Number.isSafeInteger(v)))
      throw Error(
        label +
          (type === 'integer' ? ' needs a whole number.' : ' needs a number.'),
      )
    if (v < s.minimum || v > s.maximum)
      throw Error(label + ' is outside the allowed range.')
  } else if (type === 'array' && Array.isArray(v)) {
    v.forEach((item, i) => validateValue(s.items || {}, item, label + '/' + i))
  } else if (
    type === 'object' &&
    v &&
    typeof v === 'object' &&
    !Array.isArray(v)
  ) {
    for (const k of s.required || []) {
      if (!has(v, k)) throw Error(label + '/' + k + ' is required.')
    }
    for (const [k, item] of Object.entries(v))
      validateValue(childSchema(s, k), item, label + '/' + k)
  } else if (
    (s.type || s['x-kubernetes-int-or-string']) &&
    (v === null || typeof v !== type || Array.isArray(v))
  ) {
    throw Error(label + ' needs a value of type ' + type + '.')
  }
}
function Fields({ schema: s, value, change, label }) {
  const [name, setName] = useState('')
  const type = fieldType(s, value)
  const choices = s.enum || (type === 'boolean' ? [false, true] : null)
  const mixed = s['x-kubernetes-int-or-string']
  const [numeric, setNumeric] = useState(type === 'integer')
  useEffect(() => {
    if (mixed && value !== '') setNumeric(typeof value === 'number')
  }, [mixed, value])
  function row(k, spec, v, update, remove) {
    const title = Array.isArray(value) ? 'Item ' + (k + 1) : k
    return (
      <div className="ko-field" key={k} role="group" aria-label={title}>
        <div className="ko-bar">
          <strong className="grow">{title}</strong>
          <small>
            {spec.type ||
              (spec['x-kubernetes-int-or-string'] ? 'integer or text' : '')}
          </small>
          {remove && !spec.readOnly && (
            <Icon label={'Remove ' + title} icon={Trash2} onClick={remove} />
          )}
        </div>
        {spec.description && (
          <small className="ko-desc" title={spec.description}>
            {spec.description}
          </small>
        )}
        {spec.readOnly ? (
          <pre>{pretty(v)}</pre>
        ) : (
          <Fields label={title} schema={spec} value={v} change={update} />
        )}
      </div>
    )
  }
  function control() {
    if (choices)
      return (
        <select
          aria-label={label}
          value={JSON.stringify(value)}
          onChange={(e) => change(JSON.parse(e.target.value))}
        >
          {choices.map((v) => (
            <option key={JSON.stringify(v)} value={JSON.stringify(v)}>
              {showValue(v)}
            </option>
          ))}
        </select>
      )
    if (type === 'array' && Array.isArray(value)) {
      const items = s.items || {}
      return (
        <>
          {value.map((v, i) =>
            row(
              i,
              items,
              v,
              (next) => change(value.with(i, next)),
              value.length <= (s.minItems || 0)
                ? null
                : () => change(value.filter((_, j) => i !== j)),
            ),
          )}
          <button
            type="button"
            disabled={value.length >= s.maxItems}
            onClick={() => change([...value, initialValue(items)])}
          >
            <Plus size={icon} /> Add item
          </button>
        </>
      )
    }
    if (
      type === 'object' &&
      value &&
      typeof value === 'object' &&
      !Array.isArray(value)
    ) {
      const keys = [...new Set([...Object.keys(value), ...(s.required || [])])]
      const optional = Object.keys(s.properties || {}).filter(
        (k) => !keys.includes(k) && !s.properties[k].readOnly,
      )
      const add = (k) =>
        change({ ...value, [k]: initialValue(childSchema(s, k)) })
      const allowKeys =
        s.additionalProperties ||
        s['x-kubernetes-preserve-unknown-fields'] ||
        (!s.properties && s.additionalProperties !== false)
      return (
        <>
          {keys.map((k) => {
            const spec = childSchema(s, k)
            return row(
              k,
              spec,
              has(value, k) ? value[k] : undefined,
              (next) => change({ ...value, [k]: next }),
              s.required?.includes(k)
                ? null
                : () => {
                    const next = { ...value }
                    delete next[k]
                    change(next)
                  },
            )
          })}
          {optional.length > 0 && (
            <select
              aria-label="Add field"
              value=""
              onChange={(e) => add(e.target.value)}
            >
              <option value="" disabled>
                Add a field…
              </option>
              {optional.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          )}
          {allowKeys && (
            <div className="ko-bar">
              <input
                className="grow"
                aria-label="New field name"
                placeholder="New field name"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
              <button
                type="button"
                disabled={
                  !name || has(value, name) || childSchema(s, name).readOnly
                }
                onClick={() => {
                  add(name)
                  setName('')
                }}
              >
                <Plus size={icon} /> Add field
              </button>
            </div>
          )}
          {!keys.length && !optional.length && !allowKeys && (
            <small>No writable fields declared.</small>
          )}
        </>
      )
    }
    const number = mixed ? numeric : type === 'integer' || type === 'number'
    return (
      <>
        {mixed && (
          <select
            aria-label={label + ' type'}
            value={numeric ? 'integer' : 'string'}
            onChange={(e) => {
              const asNumber = e.target.value === 'integer'
              setNumeric(asNumber)
              change(
                asNumber
                  ? /^-?\d+$/.test(value)
                    ? Number(value)
                    : ''
                  : String(value),
              )
            }}
          >
            <option value="string">Text</option>
            <option value="integer">Integer</option>
          </select>
        )}
        {number ? (
          <input
            type="number"
            min={s.minimum}
            max={s.maximum}
            step={type === 'integer' || mixed ? 1 : 'any'}
            aria-label={label}
            value={value ?? ''}
            required
            onChange={(e) =>
              change(e.target.value === '' ? '' : e.target.valueAsNumber)
            }
          />
        ) : (
          <textarea
            rows={2}
            aria-label={label}
            spellCheck={false}
            value={value ?? ''}
            onChange={(e) => change(e.target.value)}
          />
        )}
      </>
    )
  }
  return (
    <div className="ko-fields">
      {s.nullable && (
        <label className="ko-check">
          <input
            type="checkbox"
            checked={value === null}
            onChange={(e) =>
              change(
                e.target.checked
                  ? null
                  : initialValue({
                      ...s,
                      default: s.default ?? undefined,
                      enum: s.enum?.filter((v) => v !== null),
                    }),
              )
            }
          />
          Set to null
        </label>
      )}
      {value !== null && control()}
    </div>
  )
}
function FieldEditor({ field: f, result, scope, close, call, done }) {
  const { schema: s, value, path } = f
  const [draft, setDraft] = useState(() =>
    value === undefined ? initialValue(s) : value,
  )
  const [raw, setRaw] = useState(null)
  const [remove, setRemove] = useState(false)
  const [review, setReview] = useState(null)
  const [error, setError] = useState('')
  const fieldPath = encodePath(path)
  const structured = ['array', 'object'].includes(fieldType(s, draft))
  function readDraft() {
    if (raw === null) return draft
    try {
      return JSON.parse(raw)
    } catch {
      throw Error('Enter a valid JSON value.')
    }
  }
  function switchEditor() {
    setError('')
    if (raw === null) return setRaw(pretty(draft))
    try {
      const next = readDraft()
      validateValue(s, next, fieldPath)
      setDraft(next)
      setRaw(null)
    } catch (e) {
      setError(message(e))
    }
  }
  async function save() {
    if (review) {
      await call({ ...review, preview: false })
      done('Field updated')
      return
    }
    const next = remove ? undefined : readDraft()
    if (!remove) validateValue(s, next, fieldPath)
    const request = {
      op: 'objects.updateField',
      uid: result.uid,
      objectVersion: result.objectVersion,
      definitionVersion: result.definitionVersion,
      schemaVersion: result.apiVersion.split('/')[1],
      fieldPath,
      removeField: remove,
      fieldJson: pretty(next),
    }
    await call({ ...request, preview: true })
    setReview(request)
    return false
  }
  const back = () => setReview(null)
  return (
    <Editor
      scope={scope}
      checks={editChecks(scope, 'schema')}
      large={structured}
      title={review ? 'Review field' : 'Edit field'}
      button={review ? (remove ? 'Remove field' : 'Save field') : 'Validate'}
      close={close}
      back={review ? back : undefined}
      save={save}
      danger={review && remove}
    >
      <strong className="code">{fieldPath}</strong>
      <small>{s.description || s.type || 'JSON value'}</small>
      {review ? (
        <>
          <small className="green">Validated by the Kubernetes API</small>
          <strong>Current value</strong>
          <pre>{pretty(value) ?? 'Unset'}</pre>
          <strong>Proposed change</strong>
          <pre>{remove ? 'Remove field' : review.fieldJson}</pre>
          <button type="button" data-back onClick={back}>
            Back to edit
          </button>
        </>
      ) : (
        <>
          <div className="ko-bar">
            <button type="button" disabled={remove} onClick={switchEditor}>
              {raw === null ? 'Edit JSON' : 'Use form'}
            </button>
            {value !== undefined && !f.required && (
              <label className="ko-check">
                <input
                  type="checkbox"
                  checked={remove}
                  onChange={(e) => setRemove(e.target.checked)}
                />
                Remove this field
              </label>
            )}
          </div>
          {!remove &&
            (raw === null ? (
              <Fields
                schema={s}
                value={draft}
                label="Field value"
                change={setDraft}
              />
            ) : (
              <textarea
                aria-label="JSON value"
                spellCheck={false}
                value={raw}
                onChange={(e) => {
                  setRaw(e.target.value)
                  setError('')
                }}
              />
            ))}
          {error && !remove && (
            <small role="alert" className="ko-alert">
              {error}
            </small>
          )}
        </>
      )}
    </Editor>
  )
}

function Schema(props) {
  const { result: r, load } = props
  const checks = editChecks(props.scope, 'schema')
  const [path, setPath] = useState([])
  const [query, setQuery] = useState('')
  const [field, setField] = useState(null)
  let schema = r.schema,
    values = r.values,
    readOnly = r.definition
  for (const key of path) {
    schema = childSchema(schema, key)
    readOnly ||= schema.readOnly
    values = has(values, key) ? values[key] : undefined
  }
  const keys = [
    ...new Set([
      ...Object.keys(schema?.properties || {}),
      ...Object.keys(values || {}),
    ]),
  ].filter(
    (key) =>
      (path.length || !['kind', 'apiVersion', 'metadata'].includes(key)) &&
      key.toLowerCase().includes(query.toLowerCase()),
  )
  function jump(next) {
    setQuery('')
    setPath(next)
  }
  return (
    <section className="ko-part">
      <div className="ko-bar">
        <div className="grow">
          <strong>{r.kind}</strong>
          <small>
            {r.apiVersion} · {r.namespaced ? 'Namespaced' : 'Cluster'}
          </small>
        </div>
        {r.definition && (
          <select
            aria-label="Schema version"
            value={r.apiVersion.split('/')[1]}
            onChange={(e) => {
              jump([])
              load(e.target.value)
            }}
          >
            {r.versions.map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        )}
      </div>
      {!path.length && r.columns.length > 0 && (
        <Stats
          facts={r.columns.map((col) => [
            col.name,
            r.definition ? col.jsonPath : showValue(col.value),
          ])}
        />
      )}
      <div className="ko-bar">
        <Icon
          label="Parent field"
          icon={ArrowLeft}
          disabled={!path.length}
          onClick={() => jump(path.slice(0, -1))}
        />
        <Filter placeholder="Filter fields" value={query} onChange={setQuery} />
      </div>
      <small className="code">
        {path.length ? encodePath(path) : 'Root fields'}
      </small>
      {keys.length ? (
        keys.map((key) => {
          const s = childSchema(schema, key)
          const value = has(values, key) ? values[key] : undefined
          const nested =
            s.properties ||
            (value && typeof value === 'object' && !Array.isArray(value))
          const required = schema?.required?.includes(key)
          const next = [...path, key]
          const canEdit = !readOnly && next[0] !== 'status' && !s.readOnly
          const edit = () =>
            setField({ schema: s, value, path: next, required, result: r })
          const row = (
            <>
              <span className="grow">
                <strong>{key}</strong>{' '}
                <span className="blue">
                  {s.type || 'JSON'}
                  {required ? ' *' : ''}
                </span>
                <small className="ko-desc" title={s.description}>
                  {s.description}
                </small>
                {!r.definition && (
                  <span className="ko-preview code">
                    {value === undefined
                      ? 'Unset'
                      : Array.isArray(value)
                        ? value.length +
                          (value.length === 1 ? ' item' : ' items')
                        : nested
                          ? Object.keys(value || {}).length + ' fields'
                          : showValue(value)}
                  </span>
                )}
                {s.enum && (
                  <small>Options · {s.enum.map(showValue).join(' / ')}</small>
                )}
              </span>
            </>
          )
          const drill = nested && (r.definition || value != null)
          return (
            <div className="ko-run" key={key}>
              {drill || canEdit ? (
                <Permit checks={drill ? null : checks}>
                  <button
                    className="ko-open"
                    onClick={drill ? () => jump(next) : edit}
                  >
                    {row}
                    {drill ? (
                      <ChevronRight size={icon} />
                    ) : (
                      <Pencil size={icon} />
                    )}
                  </button>
                </Permit>
              ) : (
                <div className="ko-open">{row}</div>
              )}
              {drill && canEdit && (
                <Icon
                  label={'Edit ' + key}
                  icon={Pencil}
                  checks={checks}
                  onClick={edit}
                />
              )}
            </div>
          )
        })
      ) : (
        <Empty>{query ? 'No matching fields' : 'No fields declared'}</Empty>
      )}
      {field && (
        <FieldEditor
          {...props}
          field={field}
          result={field.result}
          close={() => setField(null)}
        />
      )}
    </section>
  )
}

const views = { scaling: Scaling, jobs: Jobs, data: Data, schema: Schema }
const headings = {
  scaling: 'Horizontal autoscalers',
  jobs: 'Execution details',
  data: 'Data keys',
  schema: 'API fields',
}
export default function Objects(props) {
  const { mode, scope } = props
  return (
    <Panel
      {...props}
      key={JSON.stringify([
        mode,
        scope.config,
        scope.context,
        scope.namespace,
        scope.kind,
        scope.name,
      ])}
    />
  )
}
function Panel(props) {
  const { mode, scope, call, notify, ask, refresh } = props
  const checks = objectRead(mode, scope)
  const blocked = usePermission(checks)
  const [result, setResult] = useState(null)
  const [state, setState] = useState('loading')
  const [nonce, reload] = useState(0)
  const [version, setVersion] = useState('')
  const uid = useRef(props.obj?.metadata.uid).current
  const callback = useRef(call)
  callback.current = call
  const View = views[mode]
  function load(v = version) {
    setVersion(v)
    reload((n) => n + 1)
  }
  useEffect(() => {
    let current = true
    if (blocked) return
    setState('loading')
    callback
      .current({
        op: 'objects.' + mode,
        ...(mode !== 'scaling' && { uid }),
        ...(mode === 'data' && { includeValues: true }),
        ...(version && { schemaVersion: version }),
      })
      .then((value) => {
        if (current) {
          setResult(value)
          setState('ready')
        }
      })
      .catch((e) => {
        if (current) {
          setState('error')
          notify(message(e), true)
        }
      })
    return () => {
      current = false
    }
  }, [
    blocked,
    mode,
    scope.config,
    scope.context,
    scope.kind,
    scope.namespace,
    scope.name,
    version,
    nonce,
  ])
  function done(text) {
    notify(text)
    refresh()
    load()
  }
  return (
    <div className="ko-root">
      <div className="ko-bar">
        <div className="grow">
          <strong>{headings[mode]}</strong>
        </div>
        {ask && ['jobs', 'scaling'].includes(mode) && (
          <Icon
            icon={Sparkles}
            label="Ask agent about this view"
            disabled={!result}
            onClick={() => ask(JSON.stringify(result, null, 2))}
          />
        )}
        <Icon
          icon={state === 'loading' ? LoaderCircle : RefreshCw}
          label="Refresh details"
          checks={checks}
          disabled={state === 'loading'}
          onClick={() => load()}
        />
      </div>
      <div className="ko-content" aria-busy={state === 'loading'}>
        {result ? (
          <div inert={state === 'loading'}>
            <View {...props} result={result} done={done} load={load} />
          </div>
        ) : blocked && blocked !== checking ? (
          <Empty>{blocked}</Empty>
        ) : state === 'loading' ? (
          <Wave label="Reading data" />
        ) : (
          <Empty>
            Unavailable
            <Permit checks={checks}>
              <button onClick={() => load()}>Retry</button>
            </Permit>
          </Empty>
        )}
        {result && state === 'error' && (
          <div role="alert" className="ko-alert">
            Showing previous data
            <Permit checks={checks}>
              <button onClick={() => load()}>Retry</button>
            </Permit>
          </div>
        )}
      </div>
    </div>
  )
}
