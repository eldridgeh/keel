import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ChevronRight,
  CircleAlert,
  Cpu,
  MemoryStick,
  RefreshCw,
  Server,
  Sparkles,
  X,
} from 'lucide-react'
import './Fleet.css'

const num = (n, dp = 1) =>
  n.toLocaleString(undefined, { maximumFractionDigits: dp })
function amount(key, value) {
  if (value == null) return '—'
  if (key === 'cpu')
    return Math.abs(value) < 1
      ? num(value * 1000, 2) + 'm'
      : num(value, 3) + (value === 1 ? ' core' : ' cores')
  if (
    ['memory', 'ephemeral-storage'].includes(key) ||
    key.startsWith('hugepages-')
  )
    return Math.abs(value) >= 2 ** 30
      ? num(value / 2 ** 30, 2) + ' GiB'
      : num(value / 2 ** 20, 2) + ' MiB'
  return num(value)
}
const nodeStatus = (n) =>
  [
    n.ready === 'True'
      ? 'Ready'
      : n.ready === 'False'
        ? 'Not ready'
        : 'Readiness unknown',
    n.cordoned && 'Cordoned',
    ...n.pressure,
  ]
    .filter(Boolean)
    .join(' · ')
const color = (n) =>
  n.ready !== 'True'
    ? 'red'
    : n.cordoned || n.pressure.length
      ? 'gold'
      : 'green'
const target = (mode, o) => ({
  mode,
  name: o?.name,
  uid: o?.uid,
  namespace: o?.namespace || '',
})
const timestamp = (t) => (t ? new Date(t).toLocaleTimeString() : '—')
function Capacity({ row }) {
  return (
    <div className="fl-capacity">
      {[
        ['cpu', 'CPU', Cpu],
        ['memory', 'Memory', MemoryStick],
      ].map(([key, label, Icon]) => {
        const cap = row.capacity?.[key],
          alloc = row.allocatable?.[key]
        return (
          <section key={key} className="fl-meter">
            <div className="row">
              <Icon size={16} />
              <strong className="grow">{label}</strong>
              <small>{amount(key, cap)} capacity</small>
            </div>
            {[
              ['Usage', row.usage?.[key], 'green'],
              ['Requests', row.requested?.[key], 'blue'],
            ].map(([name, value, tone]) => {
              const ratio = alloc && value != null ? value / alloc : null
              return (
                <div key={name} className="fl-track">
                  <small>{name}</small>
                  <div className="fl-bar">
                    <i
                      className={ratio > 1 ? 'gold' : tone}
                      style={{
                        width:
                          Math.min(100, Math.max(0, (ratio || 0) * 100)) + '%',
                      }}
                    />
                  </div>
                  <span>{amount(key, value)}</span>
                </div>
              )
            })}
            <small>{amount(key, alloc)} allocatable</small>
          </section>
        )
      })}
    </div>
  )
}
function PodList({ pods, openResource, go }) {
  return (
    <div className="fl-group">
      {pods.map((p) => (
        <div key={p.uid} className="fl-split">
          <button
            className="fl-row"
            onClick={() => openResource('pods', p.name, p.namespace)}
          >
            <span className="grow">
              {p.name}
              <small>
                {p.namespace}
                {p.node ? ' · ' + p.node : ''}
              </small>
            </span>
            <small
              className={
                p.reason === 'Running' || p.reason === 'Succeeded'
                  ? 'mut'
                  : p.state === 'Pending'
                    ? 'gold'
                    : 'red'
              }
            >
              {p.reason}
            </small>
          </button>
          {p.state === 'Pending' && !p.node && (
            <button
              className="blue"
              onClick={() => go(target('scheduling', p))}
            >
              Why?
            </button>
          )}
        </div>
      ))}
    </div>
  )
}
function Overview({ d, go, openResource }) {
  const [view, setView] = useState('Nodes')
  const bad = d.nodes.filter((n) => color(n) !== 'green')
  const ready = d.nodes.filter((n) => n.ready === 'True').length
  const problems = d.problems.length + bad.length
  return (
    <>
      <div className="fl-stats">
        {[
          [
            'Ready nodes',
            ready + ' / ' + d.nodes.length,
            ready !== d.nodes.length ? 'gold' : 'green',
          ],
          ['Active pods', d.active],
          ['Pending', d.pending, d.pending ? 'gold' : ''],
          ['Kubernetes', d.version],
        ].map(([label, value, tone]) => (
          <div key={label}>
            <small>{label}</small>
            <strong className={tone}>{value ?? '—'}</strong>
          </div>
        ))}
      </div>
      <Capacity row={d.totals} />
      <div className="fl-tabs">
        {['Nodes', 'Problems'].map((v) => (
          <button aria-pressed={v === view} key={v} onClick={() => setView(v)}>
            {v} · {v === 'Nodes' ? d.nodes.length : problems}
          </button>
        ))}
      </div>
      <div key={view} className="fl-block fade">
        <div className="fl-group">
          {(view === 'Nodes' ? d.nodes : bad).map((n) => (
            <button
              key={n.uid}
              className="fl-row"
              onClick={() => go(target('node', n))}
            >
              <Server className={color(n)} size={16} />
              <span className="grow">
                {n.name}
                <small>{nodeStatus(n)}</small>
              </span>
              <small className="fl-compute">
                CPU {amount('cpu', n.usage?.cpu)}
                <br />
                {amount('memory', n.usage?.memory)}
              </small>
              <small>{n.requested?.pods ?? '—'} pods</small>
              <ChevronRight size={14} />
            </button>
          ))}
        </div>
        {view === 'Problems' && (
          <PodList pods={d.problems} openResource={openResource} go={go} />
        )}
        {view === 'Problems' && !problems && (
          <p className="empty">
            {d.active == null
              ? 'Pod health unavailable.'
              : 'No current node or pod issues found.'}
          </p>
        )}
        {view === 'Nodes' && !d.nodes.length && (
          <p className="empty">No nodes in this context.</p>
        )}
      </div>
    </>
  )
}

function Node({ d, openResource, go, edit }) {
  const [view, setView] = useState('Conditions')
  return (
    <>
      <div className="fl-nodehead">
        <div className="grow">
          <strong className={color(d)}>{nodeStatus(d)}</strong>
          <small>
            {[d.version, d.info.architecture, d.info.osImage]
              .filter(Boolean)
              .join(' · ')}
          </small>
        </div>
        <button
          onClick={() => edit({ type: d.cordoned ? 'uncordon' : 'cordon' })}
        >
          {d.cordoned ? 'Uncordon' : 'Cordon'}
        </button>
        <button
          className="danger"
          disabled={!d.pods}
          onClick={() => edit({ type: 'drain' })}
        >
          Drain
        </button>
      </div>
      <Capacity row={d} />
      <div className="fl-tabs">
        {['Conditions', 'Pods', 'Taints', 'Labels'].map((v) => (
          <button key={v} aria-pressed={v === view} onClick={() => setView(v)}>
            {v}
          </button>
        ))}
      </div>
      <div key={view} className="fl-block fade">
        {view === 'Conditions' && (
          <>
            <small>
              {d.requested?.pods ?? '—'} of {d.allocatable.pods ?? '—'} pod
              slots occupied · Metrics {timestamp(d.measuredAt)}
            </small>
            <div className="fl-group">
              {d.conditions.map((c) => (
                <div key={c.type} className="fl-line">
                  <span className="grow">
                    {c.type}
                    <small>{c.message || c.reason}</small>
                  </span>
                  <strong
                    className={
                      c.status === 'Unknown'
                        ? 'gold'
                        : c.type === 'Ready'
                          ? c.status === 'True'
                            ? 'green'
                            : 'red'
                          : c.status === 'True'
                            ? 'gold'
                            : 'mut'
                    }
                  >
                    {c.status}
                  </strong>
                </div>
              ))}
            </div>
            <button onClick={() => openResource('nodes', d.name, '')}>
              Inspect node <ChevronRight size={14} />
            </button>
          </>
        )}
        {view === 'Pods' &&
          (d.pods?.length ? (
            <PodList pods={d.pods} openResource={openResource} go={go} />
          ) : (
            <p className="empty">
              {d.pods ? 'No assigned pods.' : 'Pod list unavailable.'}
            </p>
          ))}
        {['Taints', 'Labels'].includes(view) &&
          (() => {
            const type = view === 'Taints' ? 'taint' : 'label'
            const items =
              type === 'label'
                ? Object.entries(d.labels).map(([key, value]) => ({
                    key,
                    value,
                  }))
                : d.taints
            return (
              <>
                <button className="fl-add" onClick={() => edit({ type })}>
                  Add {type}
                </button>
                <div className="fl-group">
                  {items.map((x) => (
                    <button
                      key={x.key + x.effect}
                      className="fl-row"
                      onClick={() => edit({ type, ...x, existing: true })}
                    >
                      <span className="grow">
                        {x.key}
                        <small className="code">
                          {x.value || '(empty)'}
                          {x.effect ? ' · ' + x.effect : ''}
                        </small>
                      </span>
                      <ChevronRight size={16} />
                    </button>
                  ))}
                </div>
                {!items.length && (
                  <p className="empty">No {view.toLowerCase()} on this node.</p>
                )}
              </>
            )
          })()}
      </div>
    </>
  )
}

function Scheduling({ d, go, openResource }) {
  const [view, setView] = useState('Nodes')
  const rows = [...d.nodes].sort(
    (a, b) => a.blockers.length - b.blockers.length,
  )
  const event = d.evidence[0]
  return (
    <>
      <section className="fl-evidence">
        <div className="row">
          <CircleAlert size={16} className={d.assigned ? 'blue' : 'gold'} />
          <strong className="grow">
            {d.assigned
              ? 'Assigned to ' + d.assigned
              : d.reason || event?.reason || d.state || 'Awaiting scheduler'}
          </strong>
          <button
            className="bare"
            onClick={() => openResource('pods', d.name, d.namespace)}
          >
            Pod <ChevronRight size={14} />
          </button>
        </div>
        <small>
          {d.scheduler} · {d.namespace}
          {event ? ' · ' + timestamp(event.time) : ''}
        </small>
        {d.gates.length > 0 && (
          <p className="gold">Scheduling gates · {d.gates.join(', ')}</p>
        )}
        <p>
          {d.assigned
            ? 'This pod already has a node. Check container startup and volume events.'
            : d.message ||
              event?.message ||
              'No scheduler explanation reported.'}
        </p>
      </section>
      <div className="fl-chips">
        {Object.entries(d.demand).map(([k, v]) => (
          <span key={k}>
            {k} <b>{amount(k, v)}</b>
          </span>
        ))}
      </div>
      <div className="fl-tabs">
        {['Nodes', 'Constraints', 'Events'].map((v) => (
          <button key={v} aria-pressed={v === view} onClick={() => setView(v)}>
            {v}
          </button>
        ))}
      </div>
      <div key={view} className="fl-block fade">
        {view === 'Nodes' && (
          <>
            <small>{d.scope}</small>
            <div className="fl-group">
              {rows.map((r) => (
                <button
                  className="fl-row"
                  key={r.uid}
                  onClick={() => go(target('node', r))}
                >
                  <span className="grow">
                    {r.name}
                    <small
                      className={
                        r.blockers.length
                          ? 'red'
                          : r.available
                            ? 'green'
                            : 'gold'
                      }
                    >
                      {r.blockers.join(' · ') ||
                        (r.available
                          ? 'No conflict found in these checks'
                          : 'Resource fit unknown')}
                    </small>
                    {r.notes.length > 0 && (
                      <small className="gold">{r.notes.join(' · ')}</small>
                    )}
                    {r.available && (
                      <small>
                        Free by requests ·{' '}
                        {Object.entries(r.available)
                          .map(([k, v]) => k + ' ' + amount(k, v))
                          .join(' · ')}
                      </small>
                    )}
                  </span>
                  <ChevronRight size={15} />
                </button>
              ))}
            </div>
            {!rows.length && <p className="empty">No nodes reported.</p>}
          </>
        )}
        {view === 'Constraints' && (
          <pre>{JSON.stringify(d.constraints, null, 2)}</pre>
        )}
        {view === 'Events' &&
          (d.evidence.length ? (
            d.evidence.map((e, i) => (
              <div key={i}>
                <strong>{e.reason}</strong>
                <small>{timestamp(e.time)}</small>
                <p>{e.message}</p>
              </div>
            ))
          ) : (
            <p className="empty">No recent scheduler events.</p>
          ))}
      </div>
    </>
  )
}

function Editor({ draft, d, call, notify, done, onClose, scope }) {
  const el = useRef()
  const [busy, setBusy] = useState(false),
    [report, setReport] = useState(null)
  const [key, setKey] = useState(draft.key || ''),
    [value, setValue] = useState(draft.value || '')
  const [effect, setEffect] = useState(draft.effect || 'NoSchedule')
  const [allowEmptyDir, setAllow] = useState(false)
  const { type, existing } = draft
  const editing = ['label', 'taint'].includes(type)
  const title = editing
    ? (existing ? 'Edit ' : 'Add ') + type
    : type[0].toUpperCase() + type.slice(1) + ' node'
  const dismiss = () => {
    if (!busy) {
      el.current.close()
      onClose()
    }
  }
  useLayoutEffect(() => {
    const dialog = el.current
    dialog.showModal()
    return () => dialog.close()
  }, [])
  async function submit(action) {
    if (busy) return
    setBusy(true)
    try {
      const result = await call({
        op: 'fleet.' + type,
        name: d.name,
        uid: d.uid,
        namespace: '',
        key,
        value,
        effect,
        action,
        allowEmptyDir,
      })
      if (type === 'drain') setReport(result)
      else {
        notify('Node updated · ' + d.name)
        el.current.close()
        onClose()
      }
      done()
    } catch (e) {
      notify(e, true)
    } finally {
      setBusy(false)
    }
  }
  const pods = d.pods || []
  const local = pods.filter((p) => p.skip === 'Local emptyDir')
  return (
    <dialog
      className="fl-editor"
      ref={el}
      aria-label={title}
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={(e) => {
        e.stopPropagation()
        e.preventDefault()
        dismiss()
      }}
    >
      <div className="fl-block">
        <div className="row">
          <h2 className="grow">{title}</h2>
          <button
            disabled={busy}
            className="bare icon"
            aria-label="Close action"
            onClick={dismiss}
          >
            <X size={16} />
          </button>
        </div>
        <small>
          {scope.context} / {d.name}
        </small>
        {report ? (
          <>
            <p>
              Node cordoned · {report.accepted.length} evictions accepted ·{' '}
              {report.blocked.length} blocked · {report.skipped.length} skipped
            </p>
            <strong>
              {report.remaining?.length ?? 'Unknown'} workloads still present
            </strong>
            <small>
              Eviction is asynchronous. Refresh the node’s pod list to follow
              termination.
            </small>
            {report.warning && <p className="gold">{report.warning}</p>}
            {[...report.blocked, ...report.skipped].map((p) => (
              <p key={p.uid}>
                {p.namespace}/{p.name}
                <small>{p.reason}</small>
              </p>
            ))}
            <button className="primary" onClick={dismiss}>
              Back to node
            </button>
          </>
        ) : (
          <>
            {type === 'drain' && (
              <>
                <p>
                  Cordon this node and request eviction for managed pods across
                  all namespaces. Kubernetes enforces disruption budgets. No
                  forced deletes.
                </p>
                <small>
                  DaemonSet, static, unmanaged and terminating pods stay in
                  place. The node stays cordoned even if evictions are blocked.
                </small>
                {local.length > 0 && (
                  <label className="row">
                    <input
                      type="checkbox"
                      checked={allowEmptyDir}
                      onChange={(e) => setAllow(e.target.checked)}
                    />
                    Include {local.length} pods with emptyDir and discard their
                    local data
                  </label>
                )}
                <strong>
                  {
                    pods.filter(
                      (p) =>
                        !p.skip ||
                        (allowEmptyDir && p.skip === 'Local emptyDir'),
                    ).length
                  }{' '}
                  eligible in this snapshot
                </strong>
              </>
            )}
            {type === 'cordon' && (
              <p>
                Stop ordinary new placements. Existing pods continue running.
              </p>
            )}
            {type === 'uncordon' && (
              <p>Make the node available to the scheduler again.</p>
            )}
            {editing && (
              <>
                <label className="stack">
                  Key
                  <input
                    disabled={existing}
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                  />
                </label>
                <label className="stack">
                  Value
                  <input
                    value={value}
                    onChange={(e) => setValue(e.target.value)}
                  />
                </label>
                {type === 'taint' && (
                  <>
                    <label className="stack">
                      Effect
                      <select
                        disabled={existing}
                        value={effect}
                        onChange={(e) => setEffect(e.target.value)}
                      >
                        {['NoSchedule', 'PreferNoSchedule', 'NoExecute'].map(
                          (x) => (
                            <option key={x}>{x}</option>
                          ),
                        )}
                      </select>
                    </label>
                    <small className={effect === 'NoExecute' ? 'gold' : ''}>
                      {effect === 'NoExecute'
                        ? 'Pods without a matching toleration can be evicted.'
                        : effect === 'NoSchedule'
                          ? 'Requires a matching toleration for new placements.'
                          : 'Discourages new placements without a matching toleration.'}
                    </small>
                  </>
                )}
              </>
            )}
            <div className="row">
              {existing && (
                <button
                  className="danger"
                  disabled={busy}
                  onClick={() => submit('remove')}
                >
                  Remove
                </button>
              )}
              <span className="grow" />
              <button disabled={busy} onClick={dismiss}>
                Cancel
              </button>
              <button
                className={type === 'drain' ? 'destructive' : 'primary'}
                disabled={busy || (editing && !key.trim())}
                onClick={() => submit('set')}
              >
                {editing ? 'Save' : title}
              </button>
            </div>
          </>
        )}
      </div>
    </dialog>
  )
}

function Page({
  page,
  scope,
  call,
  go,
  back,
  openResource,
  ask,
  notify,
  refresh,
  active,
}) {
  const [d, setData] = useState(null),
    [reload, tick] = useState(0),
    [busy, setBusy] = useState(true)
  const [draft, edit] = useState(null),
    [error, fail] = useState('')
  const { mode, name, uid, namespace } = page
  const callbacks = useRef({ call, notify })
  callbacks.current = { call, notify }
  const load = () => tick((i) => i + 1)
  useEffect(() => {
    let live = true
    if (!active) return
    if (mode !== 'overview' && !name) {
      fail('Select a pod or node to continue.')
      setBusy(false)
      return
    }
    setBusy(true)
    callbacks.current
      .call({
        op: mode === 'overview' ? 'fleet.summary' : 'fleet.' + mode,
        name,
        namespace,
        uid,
      })
      .then((result) => {
        if (live) {
          setData(result)
          fail('')
        }
      })
      .catch((e) => {
        if (live) {
          fail(e.message || String(e))
          callbacks.current.notify(e, true)
        }
      })
      .finally(() => {
        if (live) setBusy(false)
      })
    return () => {
      live = false
    }
  }, [active, reload, mode, name, namespace, uid, scope.context, scope.config])
  const evidence = () => {
    const data =
      mode === 'overview'
        ? {
            totals: d.totals,
            problems: d.problems.slice(0, 8),
            nodes: d.nodes.slice(0, 5),
          }
        : d
    ask(
      JSON.stringify({
        context: scope.context,
        mode,
        name,
        namespace,
        warnings: d.warnings,
        sampledAt: d.sampledAt,
        ...data,
      }),
    )
  }
  return (
    <div hidden={!active} className="fl-page" aria-busy={busy}>
      <div className="fl-toolbar">
        {back && (
          <button
            autoFocus
            onClick={back}
            aria-label="Back to previous view"
            title="Back"
          >
            <ArrowLeft size={15} />
          </button>
        )}
        <div className="grow">
          <strong>{name || scope.context}</strong>
          <small>
            {error
              ? 'Stale · refresh failed'
              : busy
                ? 'Refreshing…'
                : d
                  ? (name ? scope.context : 'All namespaces') +
                    ' · ' +
                    timestamp(d.sampledAt)
                  : 'Unavailable'}
          </small>
        </div>
        {d?.warnings.length > 0 && (
          <button
            className="gold"
            title={d.warnings.join('\n')}
            aria-label="View data gaps"
            onClick={() => notify(d.warnings.join('\n'), true)}
          >
            <CircleAlert size={15} />
            <span className="fl-caption">Partial</span>
          </button>
        )}
        <button
          disabled={busy}
          title="Refresh snapshot"
          aria-label="Refresh snapshot"
          onClick={load}
        >
          <RefreshCw size={15} />
        </button>
        <button
          disabled={!d}
          title="Ask agent"
          aria-label="Ask agent"
          className="blue"
          onClick={evidence}
        >
          <Sparkles size={15} />
          <span className="fl-caption">Ask</span>
        </button>
      </div>
      <div className="fl-scroll">
        {!d ? (
          <div className="empty">{busy ? 'Reading cluster state…' : error}</div>
        ) : (
          <div className="fl-block fade">
            {mode === 'overview' ? (
              <Overview {...{ d, go, openResource }} />
            ) : mode === 'node' ? (
              <Node {...{ d, go, openResource, edit }} />
            ) : (
              <Scheduling {...{ d, go, openResource }} />
            )}
          </div>
        )}
      </div>
      {draft && (
        <Editor
          {...{ draft, d, scope, call, notify }}
          done={() => {
            load()
            refresh()
          }}
          onClose={() => edit(null)}
        />
      )}
    </div>
  )
}

export default function Fleet({ mode, obj, pods = [], ...props }) {
  const options = (obj?.kind === 'Pod' ? [obj] : pods).map((p) => ({
    name: p.metadata.name,
    namespace: p.metadata.namespace,
    uid: p.metadata.uid,
    pending: p.status?.phase === 'Pending',
  }))
  const selected =
    mode === 'node'
      ? obj?.metadata
      : options.find((p) => p.pending) || options[0]
  const [stack, setStack] = useState(() => [
    target(mode, mode === 'overview' ? null : selected),
  ])
  const [picker, pick] = useState(selected?.uid)
  const origins = useRef([])
  const go = (p) => {
    origins.current.push(document.activeElement)
    setStack((s) => [...s, p])
  }
  const back = () => {
    const el = origins.current.pop()
    setStack((s) => s.slice(0, -1))
    requestAnimationFrame(() => el?.focus({ preventScroll: true }))
  }
  return (
    <div
      className="fl-root"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && stack.length > 1) {
          e.preventDefault()
          e.stopPropagation()
          back()
        }
      }}
    >
      {mode === 'scheduling' && options.length > 1 && stack.length === 1 && (
        <select
          aria-label="Pod to diagnose"
          value={picker}
          onChange={(e) => {
            pick(e.target.value)
            setStack([
              target(
                mode,
                options.find((p) => p.uid === e.target.value),
              ),
            ])
          }}
        >
          {options.map((p) => (
            <option key={p.uid} value={p.uid}>
              {p.name}
            </option>
          ))}
        </select>
      )}
      {stack.map((page, i) => (
        <Page
          key={i + '-' + page.uid}
          {...props}
          active={i === stack.length - 1}
          page={page}
          go={go}
          back={i ? back : null}
        />
      ))}
    </div>
  )
}
