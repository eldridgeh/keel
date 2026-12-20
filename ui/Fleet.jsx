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
import Wave from './Wave.jsx'
import { Permit, need, anyOf, usePermission, checking } from './Permissions.jsx'
import { views } from './features.js'
import './Fleet.css'

// The shell restores this same modal object on Back from the resource browser.
// Retain navigation and scroll positions only for that history entry.
const navigation = new WeakMap()
const remembered = new WeakMap()

export function fleetRead(mode, target) {
  if (mode === 'overview') return need('list', 'nodes')
  if (!target?.name) return null
  return mode === 'node'
    ? need('get', 'nodes', '', target.name)
    : need('get', 'pods', target.namespace, target.name)
}
function detailChecks(mode, target) {
  return anyOf(
    mode === 'node'
      ? need('get', 'nodes')
      : need('get', 'pods', target.namespace),
    fleetRead(mode, target),
  )
}

function PodOption({ pod }) {
  const reason = usePermission(detailChecks('scheduling', pod))
  return (
    <option value={pod.uid} disabled={!!reason} title={reason || undefined}>
      {pod.name}
    </option>
  )
}

const nodeEdit = (node) => [
  fleetRead('node', node),
  need('patch', 'nodes', '', node.name),
]
// A resumed drain is bound to the original Pod UIDs. Never ask for
// permission to evict a replacement, a DaemonSet, or another skipped Pod.
function useNodeChecks(node, type, report, allowEmptyDir = false) {
  const drain = type === 'drain'
  const checks = drain
    ? [
        fleetRead('node', node),
        need('list', 'pods'),
        !node.cordoned &&
          !report?.resume &&
          need('patch', 'nodes', '', node.name),
      ]
    : nodeEdit(node)
  const blocked = usePermission(checks)
  if (!drain || blocked || !node.pods) return checks
  const pending = report?.resume && new Set(report.resume.pending)
  for (const p of node.pods) {
    if (pending && !pending.has(p.uid)) continue
    if (p.skip && !(allowEmptyDir && p.skip === 'Local emptyDir')) continue
    checks.push(need('create', 'pods', p.namespace, p.name, 'eviction'))
  }
  return checks
}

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
function PodList({ pods, go }) {
  return (
    <div className="fl-group">
      {pods.map((p) => (
        <div key={p.uid} className="fl-split">
          <Permit
            lazy={pods.length > 20}
            checks={detailChecks('scheduling', p)}
          >
            <button
              className="fl-row"
              onClick={() => go(target('scheduling', p))}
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
          </Permit>
          {p.state === 'Pending' && !p.node && (
            <Permit
              lazy={pods.length > 20}
              checks={detailChecks('scheduling', p)}
            >
              <button
                className="blue"
                onClick={() => go(target('scheduling', p))}
              >
                Why?
              </button>
            </Permit>
          )}
        </div>
      ))}
    </div>
  )
}
function Overview({ d, go, view, setView }) {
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
            <Permit
              key={n.uid}
              lazy={d.nodes.length > 20}
              checks={detailChecks('node', n)}
            >
              <button className="fl-row" onClick={() => go(target('node', n))}>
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
            </Permit>
          ))}
        </div>
        {view === 'Problems' && <PodList pods={d.problems} go={go} />}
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

function Node({ d, openResource, go, edit, view, setView, report }) {
  const checks = nodeEdit(d)
  const drain = useNodeChecks(d, 'drain', report, report?.resume?.allowEmptyDir)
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
        <Permit checks={checks}>
          <button
            onClick={() => edit({ type: d.cordoned ? 'uncordon' : 'cordon' })}
          >
            {d.cordoned ? 'Uncordon' : 'Cordon'}
          </button>
        </Permit>
        <Permit checks={drain}>
          <button
            className="danger fl-drain-button"
            disabled={!d.pods}
            title={
              !d.pods
                ? 'Cannot inspect the Pods assigned to this node.'
                : undefined
            }
            onClick={() => edit({ type: 'drain' })}
          >
            {report?.resume ? 'Resume drain' : 'Drain'}
          </button>
        </Permit>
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
            <Permit checks={need('list', 'nodes')}>
              <button onClick={() => openResource('nodes', d.name, '')}>
                Inspect node <ChevronRight size={14} />
              </button>
            </Permit>
          </>
        )}
        {view === 'Pods' &&
          (d.pods?.length ? (
            <PodList pods={d.pods} go={go} />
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
                <Permit checks={checks}>
                  <button className="fl-add" onClick={() => edit({ type })}>
                    Add {type}
                  </button>
                </Permit>
                <div className="fl-group">
                  {items.map((x) => (
                    <Permit checks={checks} key={x.key + x.effect}>
                      <button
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
                    </Permit>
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

function Scheduling({ d, go, openResource, view, setView }) {
  const rows = [...d.nodes].sort(
    (a, b) => a.blockers.length - b.blockers.length,
  )
  const event = d.evidence.find((e) => !e.object || e.object.startsWith('Pod/'))
  const priority = d.preemption
  const claims = d.claims || []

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
          <Permit checks={need('list', 'pods', d.namespace)}>
            <button
              className="bare"
              onClick={() => openResource('pods', d.name, d.namespace)}
            >
              Pod <ChevronRight size={14} />
            </button>
          </Permit>
        </div>
        <small>
          {d.scheduler} · {d.namespace}
          {event ? ' · ' + timestamp(event.time) : ''}
        </small>
        {d.podGroup && (
          <small>
            PodGroup {d.podGroup.name} · {d.podGroup.phase || 'Phase unknown'}
            {d.podGroup.minMember != null &&
              ' · Minimum members ' + d.podGroup.minMember}
          </small>
        )}
        {d.queue && (
          <small>
            Queue {d.queue.name} · {d.queue.state || 'State unknown'}
            {d.queue.pending != null && ' · Pending ' + d.queue.pending}
          </small>
        )}
        {!d.assigned && priority?.nominatedNode && (
          <small className="gold">
            Nominated for {priority.nominatedNode} · Assignment pending
          </small>
        )}
        {priority?.reported && !d.assigned && (
          <small>Preemption mentioned · See Events and Constraints</small>
        )}
        {d.gates.length > 0 && (
          <p className="gold">Scheduling gates · {d.gates.join(', ')}</p>
        )}
        <p>
          {d.assigned
            ? 'This pod already has a node. Check container startup and volume events.'
            : d.message ||
              event?.message ||
              d.podGroup?.conditions?.find((c) => c.message)?.message ||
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
        {[
          'Nodes',
          'Constraints',
          'Events',
          ...(claims.length ? ['Volumes'] : []),
        ].map((v) => (
          <button key={v} aria-pressed={v === view} onClick={() => setView(v)}>
            {v}
          </button>
        ))}
      </div>
      <div key={view} className="fl-block fade">
        {view === 'Nodes' && (
          <>
            <small>{d.scope}</small>
            {d.scheduler !== 'default-scheduler' && (
              <small className="gold">
                The {d.scheduler} scheduler can apply different filters. Check
                its events and queue status.
              </small>
            )}
            {claims.some((c) => c.issue) && (
              <button
                className="fl-row gold"
                onClick={() => setView('Volumes')}
              >
                Check volume binding · {claims.find((c) => c.issue).issue}{' '}
                <ChevronRight size={14} />
              </button>
            )}
            <div className="fl-group">
              {rows.map((r) => (
                <Permit
                  key={r.uid}
                  lazy={rows.length > 20}
                  checks={detailChecks('node', r)}
                >
                  <button
                    className="fl-row"
                    onClick={() => go(target('node', r))}
                  >
                    <span className="grow">
                      {r.name}
                      <small
                        className={
                          r.blockers.length
                            ? 'red'
                            : r.assessment === 'unknown' || !r.available
                              ? 'gold'
                              : 'mut'
                        }
                      >
                        {r.blockers.join(' · ') ||
                          (!r.available
                            ? 'Resource fit unknown'
                            : r.assessment === 'unknown'
                              ? 'Placement uncertain'
                              : 'No conflict found in these checks')}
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
                </Permit>
              ))}
            </div>
            {!rows.length && (
              <p className="empty">
                {d.warnings.some((w) => w.startsWith('Node list unavailable'))
                  ? 'Node list unavailable.'
                  : 'No nodes reported.'}
              </p>
            )}
          </>
        )}
        {view === 'Volumes' &&
          claims.map((c) => (
            <section key={c.name} className="fl-evidence">
              <strong>{c.name}</strong>
              <small>
                {[c.phase || 'Phase unknown', c.storageClass, c.bindingMode]
                  .filter(Boolean)
                  .join(' · ')}
              </small>
              {c.volume && <small>PV · {c.volume}</small>}
              {c.selectedNode && (
                <small>Selected for provisioning · {c.selectedNode}</small>
              )}
              {c.issue && <p className="gold">{c.issue}</p>}
              {(c.nodeAffinity || c.allowedTopologies) && (
                <pre>
                  {JSON.stringify(
                    c.nodeAffinity || c.allowedTopologies,
                    null,
                    2,
                  )}
                </pre>
              )}
            </section>
          ))}
        {view === 'Constraints' && (
          <>
            {priority && (
              <section className="fl-evidence">
                <strong>Preemption</strong>
                <small>
                  Priority {priority.priority ?? 'unknown'}
                  {priority.priorityClassName &&
                    ' · ' + priority.priorityClassName}{' '}
                  · {priority.policy || 'Policy unspecified'}
                </small>
                <p>
                  {priority.reported
                    ? 'Preemption is mentioned in scheduler evidence.'
                    : 'No preemption details in the available evidence.'}{' '}
                  The comparison uses current requests and assumes no evictions.
                </p>
              </section>
            )}
            {(d.podGroup || d.queue) && (
              <pre>
                {JSON.stringify(
                  { podGroup: d.podGroup, queue: d.queue },
                  null,
                  2,
                )}
              </pre>
            )}
            <pre>{JSON.stringify(d.constraints, null, 2)}</pre>
          </>
        )}
        {view === 'Events' &&
          (d.evidence.length ? (
            d.evidence.map((e, i) => (
              <div key={i}>
                <strong>{e.reason}</strong>
                <small>
                  {[e.object, e.reporter, timestamp(e.time)]
                    .filter(Boolean)
                    .join(' · ')}
                </small>
                <p>{e.message}</p>
              </div>
            ))
          ) : (
            <p className="empty">
              {d.warnings.some((w) => w.includes('events unavailable'))
                ? 'Event history incomplete.'
                : 'No recent scheduler events.'}
            </p>
          ))}
      </div>
    </>
  )
}

function Editor({
  draft,
  d,
  call,
  notify,
  done,
  onClose,
  scope,
  report,
  setReport,
}) {
  const el = useRef()
  const [busy, setBusy] = useState(false)
  const [batchSize, setBatchSize] = useState(report?.batchSize || 20)
  const [key, setKey] = useState(draft.key || ''),
    [value, setValue] = useState(draft.value || '')
  const [effect, setEffect] = useState(draft.effect || 'NoSchedule')
  const [allowEmptyDir, setAllow] = useState(
    report?.resume?.allowEmptyDir ?? false,
  )
  const { type, existing } = draft
  const checks = useNodeChecks(d, type, report, allowEmptyDir)
  const blocked = usePermission(checks)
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
    if (busy || blocked) return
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
        batchSize,
        resume: report?.resume,
      })
      if (type === 'drain') {
        const progress = { ...result, batchSize }
        for (const key of [
          'accepted',
          'blocked',
          'unknown',
          'skipped',
          'noLongerAssigned',
        ])
          progress[key] = [...(report?.[key] || []), ...(result[key] || [])]
        setReport(progress)
      } else {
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
      className={'fl-editor' + (type === 'drain' ? ' fl-drain' : '')}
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
            <div
              className="fl-progress fl-block"
              aria-live="polite"
              aria-busy={busy}
            >
              <p>
                {report.cordoned
                  ? 'Node cordoned'
                  : report.cordoned === false
                    ? 'Node uncordoned'
                    : 'Cordon unconfirmed'}{' '}
                · {report.accepted.length}{' '}
                {report.accepted.length === 1 ? 'eviction' : 'evictions'}{' '}
                accepted · {report.blocked.length} blocked ·{' '}
                {report.unknown.length} uncertain · {report.skipped.length}{' '}
                skipped
              </p>
              <strong>
                {report.remaining
                  ? report.remaining.length +
                    ' ' +
                    (report.remaining.length === 1 ? 'workload' : 'workloads') +
                    ' still present'
                  : 'Remaining workloads unknown'}
              </strong>
              <small>
                Eviction is asynchronous. Refresh the node’s pod list to follow
                termination.
                {report.noLongerAssigned.length > 0 &&
                  ' ' +
                    report.noLongerAssigned.length +
                    ' original Pods no longer assigned.'}
              </small>
              {report.warning && <p className="gold">{report.warning}</p>}
              {report.resume && report.cordoned && (
                <p>
                  Original Pods left to check · {report.resume.pending.length}.
                  Batch limit · {batchSize}.
                </p>
              )}
              {report.unknown.length > 0 && (
                <small className="gold">
                  Verify uncertain requests before retrying. Continue skips
                  them.
                </small>
              )}
              {[
                ['Uncertain', report.unknown],
                ['Blocked', report.blocked],
                ['Skipped', report.skipped],
                ['Accepted', report.accepted],
              ].map(
                ([label, items]) =>
                  items.length > 0 && (
                    <details
                      key={label}
                      open={label === 'Uncertain' || label === 'Blocked'}
                    >
                      <summary>
                        {label} · {items.length}
                      </summary>
                      {items.map((p) => (
                        <p key={p.uid}>
                          {p.namespace}/{p.name}
                          <small>{p.reason}</small>
                          {label === 'Uncertain' && (
                            <small>UID · {p.uid}</small>
                          )}
                        </p>
                      ))}
                    </details>
                  ),
              )}
            </div>
            <div className="row">
              <button disabled={busy} onClick={dismiss}>
                Back to node
              </button>
              <span className="grow" />
              {report.resume && report.cordoned && (
                <Permit checks={checks}>
                  <button
                    disabled={busy}
                    className="destructive"
                    onClick={() => submit('set')}
                  >
                    {busy ? 'Requesting…' : 'Continue drain'}
                  </button>
                </Permit>
              )}
            </div>
          </>
        ) : (
          <>
            {type === 'drain' && (
              <div className="fl-progress fl-block">
                <p>
                  Cordon this node and request eviction for managed pods across
                  all namespaces. Kubernetes enforces disruption budgets. No
                  forced deletes. Review each batch before continuing.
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
                      disabled={busy}
                      onChange={(e) => setAllow(e.target.checked)}
                    />
                    Include {local.length} pods with emptyDir and discard their
                    local data
                  </label>
                )}
                <label className="row">
                  Pods per batch
                  <select
                    value={batchSize}
                    disabled={busy}
                    onChange={(e) => setBatchSize(Number(e.target.value))}
                  >
                    {[1, 5, 10, 20].map((n) => (
                      <option key={n}>{n}</option>
                    ))}
                  </select>
                </label>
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
              </div>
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
                <Permit checks={checks}>
                  <button
                    className="danger"
                    disabled={busy}
                    onClick={() => submit('remove')}
                  >
                    Remove
                  </button>
                </Permit>
              )}
              <span className="grow" />
              <button disabled={busy} onClick={dismiss}>
                Cancel
              </button>
              <Permit checks={checks}>
                <button
                  className={type === 'drain' ? 'destructive' : 'primary'}
                  disabled={busy || (editing && !key.trim())}
                  onClick={() => submit('set')}
                >
                  {busy ? 'Requesting…' : editing ? 'Save' : title}
                </button>
              </Permit>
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
  publish,
  covered,
  active,
}) {
  const [d, setData] = useState(null),
    [reload, tick] = useState(0),
    [busy, setBusy] = useState(true)
  const [draft, edit] = useState(null),
    [error, fail] = useState('')
  const { mode, name, uid, namespace } = page
  const checks = fleetRead(mode, page)
  const blocked = usePermission(checks)
  const state = useRef(remembered.get(page) || {}).current
  const [report, setReport] = useState(state.report)
  const [view, setView] = useState(
    state.view || (mode === 'node' ? 'Conditions' : 'Nodes'),
  )
  const scroll = useRef()
  const callbacks = useRef()
  callbacks.current = { call, notify, publish }
  useLayoutEffect(() => {
    remembered.set(page, state)
    state.view = view
    state.report = report
  }, [state, page, view, report])
  useLayoutEffect(() => {
    if (active && d && scroll.current && state.top)
      scroll.current.scrollTop = state.top
  }, [active, !!d, state])
  useEffect(() => {
    if (!active || covered) return
    callbacks.current.publish?.({
      kind: mode === 'node' ? 'nodes' : mode === 'scheduling' ? 'pods' : '',
      name: name || '',
      namespace,
      uid: uid || d?.uid || '',
      view: views[mode][0],
      tab: draft?.type || view,
      observedAt: d?.sampledAt,
      scheduler: d?.scheduler,
      pod: mode === 'scheduling' ? name : undefined,
      podUid: mode === 'scheduling' ? uid || d?.uid : undefined,
    })
  }, [
    active,
    covered,
    mode,
    name,
    namespace,
    uid,
    d?.uid,
    d?.scheduler,
    d?.sampledAt,
    view,
    draft?.type,
  ])
  const load = () => tick((i) => i + 1)
  useEffect(() => {
    let live = true
    if (!active || blocked) return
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
  }, [
    active,
    reload,
    mode,
    name,
    namespace,
    uid,
    scope.context,
    scope.config,
    blocked,
  ])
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
        view,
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
        <Permit checks={checks}>
          <button
            disabled={busy}
            title="Refresh snapshot"
            aria-label="Refresh snapshot"
            onClick={load}
          >
            <RefreshCw size={15} />
          </button>
        </Permit>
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
      <div
        className="fl-scroll"
        ref={scroll}
        onScroll={(e) => {
          if (active && d) state.top = e.currentTarget.scrollTop
        }}
      >
        {blocked && blocked !== checking ? (
          <div className="empty">{blocked}</div>
        ) : !d ? (
          busy ? (
            <Wave label="Reading cluster" />
          ) : (
            <div className="empty">{error}</div>
          )
        ) : (
          <div className="fl-block fade">
            {mode === 'overview' ? (
              <Overview {...{ d, go, view, setView }} />
            ) : mode === 'node' ? (
              <Node {...{ d, go, openResource, edit, view, setView, report }} />
            ) : (
              <Scheduling {...{ d, go, openResource, view, setView }} />
            )}
          </div>
        )}
      </div>
      {draft && (
        <Editor
          {...{ draft, d, scope, call, notify, setReport }}
          report={draft.type === 'drain' ? report : null}
          done={() => {
            if (draft.type === 'uncordon') setReport(null)
            load()
            refresh()
          }}
          onClose={() => {
            if (!report?.resume || !report.cordoned) setReport(null)
            edit(null)
          }}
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
  const [stack, setStack] = useState(
    () =>
      navigation.get(props.modal) || [
        target(mode, mode === 'overview' ? null : selected),
      ],
  )
  useLayoutEffect(() => {
    if (props.modal) navigation.set(props.modal, stack)
  }, [props.modal, stack])
  const [picker, pick] = useState(stack[0].uid)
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
            <PodOption key={p.uid} pod={p} />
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
