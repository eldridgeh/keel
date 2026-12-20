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
import './Objects.css'

const stamp = (v) => (v ? new Date(v).toLocaleString() : '—')
const encodePath = (path) =>
  '/' + path.map((p) => p.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')
const message = (e) => e?.message || String(e)
const showValue = (v) =>
  v == null ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v)
const icon = 16
function Icon({ label, icon: Glyph, ...props }) {
  return (
    <button type="button" title={label} aria-label={label} {...props}>
      <Glyph size={icon} />
    </button>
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
  close,
  save,
  button,
  children,
  danger,
  disabled,
  scope,
  readOnly,
}) {
  const ref = useRef(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  useLayoutEffect(() => {
    const el = ref.current
    el.showModal()
    el.querySelector('[data-first]')?.focus()
    return () => el.close()
  }, [])
  async function submit(e) {
    e.preventDefault()
    if (busy || disabled || readOnly) return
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
      className="ko-dialog"
      ref={ref}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!busy) close()
      }}
    >
      <form onSubmit={submit}>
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
            <button
              className={danger ? 'destructive' : 'primary'}
              disabled={busy || disabled}
            >
              {busy && <LoaderCircle className="ko-spin" size={icon} />}
              {button}
            </button>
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

function Scaling({ result, scope, openResource }) {
  if (!result.length) return <Empty>No autoscaler targets this workload.</Empty>
  return result.map((h) => (
    <section key={h.name} className="ko-part">
      <div className="ko-bar">
        <button
          className="ko-link"
          onClick={() =>
            openResource(
              'horizontalpodautoscalers.autoscaling',
              h.name,
              scope.namespace,
            )
          }
        >
          {h.name}
          <ArrowUpRight size={icon} />
        </button>
        <span className="grow" />
        <button
          className="ko-link"
          onClick={() =>
            openResource(h.target.kind, h.target.name, scope.namespace)
          }
        >
          {h.target.kind} / {h.target.name}
          <ArrowUpRight size={icon} />
        </button>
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
                <span className="mut"> / {metricText(m.target, m.target)}</span>
              </div>
              {percent != null && (
                <div className="ko-track">
                  <i
                    style={{
                      width: Math.min(100, percent) + '%',
                      background: percent > 100 ? 'var(--gold)' : 'var(--blue)',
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
  ))
}

function Jobs({ result: r, scope, call, openResource, done }) {
  const [edit, setEdit] = useState(null)
  const [schedule, setSchedule] = useState(r.schedule || '')
  const cron = r.kind === 'CronJob'
  const toggle = r.suspended ? 'Resume' : 'Suspend'
  function open(action, row) {
    setSchedule(r.schedule || '')
    setEdit({ action, row })
  }
  const action = edit?.action
  async function save() {
    if (action === 'Schedule') {
      await call({
        op: 'objects.schedule',
        objectVersion: r.objectVersion,
        schedule,
      })
      done('Schedule updated')
    } else if (action === toggle) {
      await call({
        op: 'objects.schedule',
        objectVersion: r.objectVersion,
        suspend: !r.suspended,
      })
      done(r.kind + ' updated')
    } else {
      const { row } = edit
      const result = await call({
        op: 'objects.retry',
        uid: row?.uid || r.uid,
        ...(row ? { name: row.name, kind: 'jobs.batch' } : {}),
      })
      done('Job ' + result.name + ' created')
      if (!cron) openResource('jobs.batch', result.name, scope.namespace)
    }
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
        <button
          className="primary"
          onClick={() => open(cron ? 'Run now' : 'Retry')}
        >
          <Play size={icon} />
          {cron ? 'Run now' : 'Retry'}
        </button>
        {(!r.run || !['Complete', 'Failed'].includes(r.run.state)) && (
          <button onClick={() => open(toggle)}>
            {r.suspended ? <Play size={icon} /> : <Pause size={icon} />}
            {toggle}
          </button>
        )}
      </div>
      <h3>
        {cron ? 'Retained Jobs' : 'Pod attempts'} · {r.history.length}
      </h3>
      {r.history.length ? (
        r.history.map((row) => (
          <div key={row.uid} className="ko-run">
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
            {cron && (
              <Icon
                icon={RefreshCw}
                label={'Retry ' + row.name}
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
          scope={scope}
          title={action === 'Schedule' ? 'Edit schedule' : action}
          button={action === 'Schedule' ? 'Save schedule' : action}
          save={save}
          close={() => setEdit(null)}
          danger={action === 'Suspend'}
          disabled={
            action === 'Schedule' &&
            (!schedule.trim() || schedule === r.schedule)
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
              <small>{r.timeZone || 'Controller time zone'}</small>
            </label>
          ) : action === toggle ? (
            <p>
              {cron
                ? r.suspended
                  ? 'Resuming can start a missed execution immediately.'
                  : 'Future executions will pause. Running Jobs continue.'
                : r.suspended
                  ? 'Resuming allows the Job controller to create pods again.'
                  : 'Suspending this Job terminates its active pods.'}
            </p>
          ) : (
            <p>
              Create a new Job using the template from{' '}
              <strong>{edit.row?.name || scope.name}</strong>? Existing runs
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
  const readOnly = result.immutable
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
      close={close}
      save={save}
      readOnly={readOnly}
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
    >
      {remove ? (
        <>
          <p>
            Remove <strong>{entry.key}</strong> from {result.kind}?
          </p>
          <button type="button" onClick={() => setRemove(false)}>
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
            {entry && !readOnly && (
              <Icon
                icon={Trash2}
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
        <button
          className="primary"
          disabled={r.immutable}
          onClick={() => setEditing({})}
        >
          <Plus size={icon} />
          Add key
        </button>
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
            onClick={() => setEditing({ entry })}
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
        <KeyEditor
          {...props}
          entry={editing.entry}
          close={() => setEditing(null)}
        />
      )}
    </section>
  )
}

function FieldEditor({ field: f, result, scope, close, call, done }) {
  const { schema: s, value, path } = f
  const choices = s.enum || (s.type === 'boolean' ? [false, true] : null)
  const plain =
    !choices &&
    value !== null &&
    s.type === 'string' &&
    !s['x-kubernetes-int-or-string']
  const [raw, setRaw] = useState(() =>
    plain
      ? (value ?? s.default ?? '')
      : (JSON.stringify(
          value === undefined ? s.default : value,
          null,
          choices ? 0 : 2,
        ) ?? ''),
  )
  const [remove, setRemove] = useState(false)
  const [review, setReview] = useState(false)
  const input = {
    op: 'objects.updateField',
    objectVersion: result.objectVersion,
    fieldPath: encodePath(path),
    removeField: remove,
    fieldJson: plain ? JSON.stringify(raw) : raw,
  }
  async function save() {
    if (!remove) {
      let parsed
      try {
        parsed = JSON.parse(input.fieldJson)
      } catch {
        throw Error('Enter a valid JSON value.')
      }
      if (
        (s.type === 'number' || s.type === 'integer') &&
        typeof parsed === 'number'
      ) {
        if (s.type === 'integer' && !Number.isInteger(parsed))
          throw Error('Enter a whole number.')
        if (parsed < s.minimum || parsed > s.maximum)
          throw Error('Value is outside the allowed range.')
      }
    }
    await call({ ...input, preview: !review })
    if (!review) {
      setReview(true)
      return false
    }
    done('Field updated')
  }
  return (
    <Editor
      scope={scope}
      title={review ? 'Review field' : 'Edit field'}
      button={review ? (remove ? 'Remove field' : 'Save field') : 'Validate'}
      close={close}
      save={save}
      danger={review && remove}
      disabled={!plain && !raw && !remove}
    >
      <strong className="code">{input.fieldPath}</strong>
      <small>{s.description || s.type || 'JSON value'}</small>
      {review ? (
        <>
          <small className="green">Validated by the Kubernetes API</small>
          <pre>
            {showValue(value)}
            {'\n→ '}
            {remove ? 'Remove field' : plain ? raw : input.fieldJson}
          </pre>
          <button type="button" onClick={() => setReview(false)}>
            Back to edit
          </button>
        </>
      ) : (
        <>
          {choices ? (
            <select
              aria-label="Field value"
              data-first
              disabled={remove}
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
            >
              <option value="">Choose a value</option>
              {choices.map((v) => (
                <option key={JSON.stringify(v)} value={JSON.stringify(v)}>
                  {showValue(v)}
                </option>
              ))}
            </select>
          ) : (
            <label>
              {plain ? 'Text' : 'JSON value'}
              <textarea
                data-first
                spellCheck={false}
                disabled={remove}
                value={raw}
                onChange={(e) => setRaw(e.target.value)}
              />
            </label>
          )}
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
        </>
      )}
    </Editor>
  )
}

function Schema(props) {
  const { result: r, load } = props
  const [path, setPath] = useState([])
  const [query, setQuery] = useState('')
  const [field, setField] = useState(null)
  let schema = r.schema,
    values = r.values
  for (const key of path) {
    schema = schema?.properties?.[key] || schema?.additionalProperties || {}
    values = values?.[key]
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
          const s =
            schema?.properties?.[key] || schema?.additionalProperties || {}
          const value = values?.[key]
          const nested =
            s.properties ||
            (value && typeof value === 'object' && !Array.isArray(value))
          const required = schema?.required?.includes(key)
          const next = [...path, key]
          const canEdit = !r.definition && next[0] !== 'status' && !s.readOnly
          const edit = () =>
            setField({ schema: s, value, path: next, required })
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
              ) : (
                <div className="ko-open">{row}</div>
              )}
              {drill && canEdit && (
                <Icon label={'Edit ' + key} icon={Pencil} onClick={edit} />
              )}
            </div>
          )
        })
      ) : (
        <Empty>{query ? 'No matching fields' : 'No fields declared'}</Empty>
      )}
      {field && (
        <FieldEditor {...props} field={field} close={() => setField(null)} />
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
  const [result, setResult] = useState(null)
  const [state, setState] = useState('loading')
  const [nonce, reload] = useState(0)
  const [version, setVersion] = useState('')
  const callback = useRef(call)
  callback.current = call
  const View = views[mode]
  function load(v = version) {
    setVersion(v)
    reload((n) => n + 1)
  }
  useEffect(() => {
    let current = true
    setState('loading')
    callback
      .current({
        op: 'objects.' + mode,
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
          disabled={state === 'loading'}
          onClick={() => load()}
        />
      </div>
      <div className="ko-content" aria-busy={state === 'loading'}>
        {result ? (
          <View {...props} result={result} done={done} load={load} />
        ) : (
          <Empty>
            {state === 'loading' ? 'Reading cluster…' : 'Unavailable'}
            {state === 'error' && <button onClick={() => load()}>Retry</button>}
          </Empty>
        )}
        {result && state === 'error' && (
          <div role="alert" className="ko-alert">
            Showing previous data<button onClick={() => load()}>Retry</button>
          </div>
        )}
      </div>
    </div>
  )
}
