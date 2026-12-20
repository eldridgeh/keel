import React, { useLayoutEffect, useEffect, useRef, useState } from 'react'
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  BarChart3,
  Bell,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  Database,
  Download,
  FileText,
  GitFork,
  HardDrive,
  LoaderCircle,
  Plus,
  RefreshCw,
  Server,
  ShieldCheck,
  SquareStack,
} from 'lucide-react'
import Pipeline, { chartReviewChecks, installChecks } from './Pipeline.jsx'
import { Permit, useHelmDriver, usePermission } from './Permissions.jsx'
import Wave from './Wave.jsx'
import './Monitor.css'

const icons = {
  metricsServer: Activity,
  kubelet: Server,
  nodeExporter: HardDrive,
  kubeStateMetrics: SquareStack,
  prometheus: BarChart3,
  victoriaMetrics: Database,
  victoriaLogs: FileText,
  victoriaTraces: GitFork,
  alertmanager: Bell,
}
const labels = {
  ready: 'Detected',
  empty: 'No data',
  missing: 'Configure',
  installed: 'No Service',
  denied: 'Access denied',
  error: 'Check connection',
}

export default function Monitor({
  scope,
  resources,
  call,
  notify,
  refresh,
  setBusy,
  publish,
}) {
  const [pipeline, setPipeline] = useState(false)
  const saved = useRef()
  const [catalog, load] = useState(null)
  const [busy, wait] = useState('Discovering services')
  const [selected, choose] = useState(null)
  const [draft, edit] = useState(null)
  const [plan, review] = useState(null)
  const [installed, remember] = useState([])
  const region = useRef()
  const scroll = useRef(0)
  const focus = useRef(null)
  const alive = useRef(true)
  const lock = useRef(false)
  const phase = pipeline
    ? 'pipeline'
    : plan
      ? 'review'
      : selected
        ? 'configure'
        : 'catalog'
  useEffect(() => {
    if (!pipeline)
      publish?.({
        view: 'Monitoring setup',
        tab: phase,
        component: selected?.id,
        endpoint: selected?.endpoint,
        namespace: plan?.namespace,
        release: plan?.release,
      })
  }, [publish, pipeline, phase, selected, plan])
  const canInstall =
    selected?.chart &&
    selected.status === 'missing' &&
    !installed.includes(selected.id)
  const driver = useHelmDriver()
  const previewChecks = canInstall ? chartReviewChecks(driver) : null
  const previewBlocked = usePermission(previewChecks)
  const missing = (c) =>
    c.chart && c.status === 'missing' && !installed.includes(c.id)
  const status = (c) =>
    installed.includes(c.id) && !['ready', 'empty'].includes(c.status)
      ? 'Submitted'
      : !c.chart
        ? 'Built in'
        : labels[c.status] || 'Unknown'

  async function task(label, fn) {
    if (lock.current) return
    lock.current = true
    if (label.startsWith('Installing ')) setBusy?.(true)
    wait(label)
    try {
      await fn()
    } catch (e) {
      if (alive.current) notify(e.message, true)
    } finally {
      lock.current = false
      if (alive.current) {
        wait('')
        if (label.startsWith('Installing ')) setBusy?.(false)
      }
    }
  }
  async function discover() {
    const result = await call({ op: 'monitor.catalog' })
    if (alive.current) load(result)
  }
  const reload = () => task('Discovering services', discover)
  useEffect(() => {
    alive.current = true
    reload()
    return () => {
      alive.current = false
    }
  }, [])
  useLayoutEffect(() => {
    const el = region.current
    if (!el) return
    el.scrollTop = phase === 'catalog' ? scroll.current : 0
    if (phase === 'catalog' && focus.current)
      el.querySelector('[data-source="' + focus.current + '"]')?.focus({
        preventScroll: true,
      })
    else if (phase !== 'catalog') el.focus({ preventScroll: true })
  }, [phase])
  function back() {
    if (plan) review(null)
    else choose(null)
  }
  useEffect(() => {
    const dialog = region.current?.closest('dialog')
    const handle = (e) => {
      if (e.type === 'keydown' && (e.key !== 'Escape' || e.isComposing)) return
      if (!selected && !busy) return
      if (!selected && busy === 'Discovering services') return
      e.preventDefault()
      e.stopPropagation()
      if (!busy) back()
    }
    dialog?.addEventListener('keydown', handle, true)
    dialog?.addEventListener('cancel', handle, true)
    return () => {
      dialog?.removeEventListener('keydown', handle, true)
      dialog?.removeEventListener('cancel', handle, true)
    }
  }, [selected, plan, busy, pipeline])
  const open = (item) => {
    const el = region.current
    scroll.current = el.scrollTop
    focus.current = item.id
    edit({
      component: item.id,
      namespace: draft?.namespace || 'monitoring',
      release: item.release || '',
      createNamespace: false,
      values: '',
    })
    choose(item)
  }
  const update = (patch) => edit((prev) => ({ ...prev, ...patch }))
  const preview = () =>
    task('Rendering chart', async () => {
      const result = await call({ op: 'monitor.preview', ...draft })
      if (alive.current) review(result)
    })
  const install = () =>
    task('Installing ' + selected.name, async () => {
      await call({
        op: 'monitor.install',
        ...draft,
        confirmation: plan.confirmation,
      })
      if (!alive.current) return
      remember((ids) => [...ids, selected.id])
      review(null)
      choose(null)
      notify(
        'Helm installed ' +
          draft.release +
          ' in ' +
          draft.namespace +
          '. Checking the endpoint…',
      )
      refresh()
      await discover()
    })
  if (pipeline)
    return (
      <Pipeline
        {...{ scope, resources, call, notify, refresh, saved, publish }}
        close={() => {
          setPipeline(false)
          reload()
        }}
      />
    )
  const Icon = icons[selected?.id] || Activity
  return (
    <div className="km" aria-busy={!!busy}>
      <div className="km-top">
        <span title={scope.context}>
          <Server size={14} />
          {plan
            ? 'Review installation'
            : !selected
              ? 'Cluster discovery'
              : canInstall
                ? 'Configure release'
                : 'Source details'}
        </span>
        {busy ? (
          <span role="status">
            <LoaderCircle className="km-spin" size={14} />
            {busy}
          </span>
        ) : !selected && catalog ? (
          <span>
            {
              catalog.components.filter((c) =>
                ['ready', 'empty'].includes(c.status),
              ).length
            }{' '}
            detected
          </span>
        ) : null}
      </div>
      <div className="km-scroll" ref={region} tabIndex={-1}>
        <div className={'km-page' + (!selected ? ' km-list' : '')} key={phase}>
          {!selected ? (
            <>
              <button
                type="button"
                aria-label="Full monitoring setup"
                className="km-full"
                data-source="pipeline"
                onClick={() => {
                  scroll.current = region.current.scrollTop
                  focus.current = 'pipeline'
                  setPipeline(true)
                }}
              >
                <Activity size={19} />
                <span>
                  <strong>Full monitoring setup</strong>
                  <small>
                    Collect metrics, logs and traces, route alerts and check
                    ingestion.
                  </small>
                </span>
                <ArrowRight size={17} />
              </button>
              <div className="km-caption">Individual components</div>
              {catalog?.components.map((item) => {
                const Glyph = icons[item.id] || Activity
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-label={
                      (missing(item) ? 'Configure ' : 'Inspect ') + item.name
                    }
                    className="km-item"
                    data-source={item.id}
                    onClick={() => open(item)}
                    disabled={!!busy}
                  >
                    <Glyph size={17} />
                    <span className="km-identity">
                      <b>{item.name}</b>
                      <small>
                        {item.endpoint ||
                          (item.chart
                            ? item.chart + ' · ' + item.version
                            : 'Kubernetes node agent')}
                      </small>
                    </span>
                    <small className="km-description">{item.description}</small>
                    <span data-status={item.status} className="km-state">
                      {missing(item) ? (
                        <Plus size={13} />
                      ) : item.status === 'ready' ? (
                        <CheckCircle2 size={13} />
                      ) : (
                        <CircleAlert size={13} />
                      )}
                      {status(item)}
                    </span>
                    <ChevronRight size={14} />
                  </button>
                )
              })}
              {!catalog &&
                (busy ? (
                  <Wave label="Discovering services" />
                ) : (
                  <div className="km-empty">
                    Discovery unavailable. Refresh to try again.
                  </div>
                ))}
            </>
          ) : (
            <>
              <div className="km-heading">
                <span>
                  <Icon size={19} />
                  <strong>{selected.name}</strong>
                </span>
                <small>
                  {selected.chart
                    ? selected.chart + ' · ' + selected.version
                    : 'Kubernetes'}
                </small>
              </div>
              {!plan ? (
                <>
                  <p>{selected.description}</p>
                  {canInstall ? (
                    <form
                      id="km-chart"
                      inert={!!busy}
                      onSubmit={(e) => {
                        e.preventDefault()
                        if (!previewBlocked) preview()
                      }}
                    >
                      <div className="km-pair">
                        <label>
                          Namespace
                          <input
                            required
                            maxLength={63}
                            value={draft.namespace}
                            onChange={(e) =>
                              update({ namespace: e.target.value })
                            }
                          />
                        </label>
                        <label>
                          Release name
                          <input
                            required
                            maxLength={53}
                            value={draft.release}
                            onChange={(e) =>
                              update({ release: e.target.value })
                            }
                          />
                        </label>
                      </div>
                      <label className="km-check">
                        <input
                          type="checkbox"
                          checked={draft.createNamespace}
                          onChange={(e) =>
                            update({ createNamespace: e.target.checked })
                          }
                        />
                        Create namespace if missing
                      </label>
                      <label>
                        Helm values · optional YAML
                        <textarea
                          spellCheck={false}
                          value={draft.values}
                          placeholder="# Use chart defaults"
                          onChange={(e) => update({ values: e.target.value })}
                        />
                      </label>
                      <small>
                        Preview downloads the pinned chart and renders it
                        locally. Helm is fetched on first use.
                      </small>
                    </form>
                  ) : (
                    <div className="km-note">
                      <b>{status(selected)}</b>
                      <span>{selected.endpoint}</span>
                      <span>{selected.detail}</span>
                      {selected.chart &&
                        !['ready', 'empty'].includes(selected.status) && (
                          <span>
                            Refresh discovery before installing another release.
                          </span>
                        )}
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="km-note">
                    <strong>
                      Install {plan.release} in {plan.context} /{' '}
                      {plan.namespace}
                    </strong>
                    <span>
                      {plan.createNamespace
                        ? 'Helm may create the namespace.'
                        : 'The namespace must already exist.'}
                    </span>
                    <span>
                      Local preview · {plan.resources.length}{' '}
                      {plan.resources.length === 1 ? 'resource' : 'resources'}.
                      Kubernetes determines the final objects at install time.
                    </span>
                  </div>
                  <div className="km-inventory">
                    {plan.resources.map((r, i) => (
                      <div key={i}>
                        <b>{r.kind}</b>
                        <span>
                          {r.namespace ? r.namespace + '/' : ''}
                          {r.name}
                          {r.storage?.length
                            ? ' · ' + r.storage.join(', ')
                            : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </>
              )}
              {selected.exclusions && (
                <small>
                  Excluded subcharts · {selected.exclusions.join(', ')}
                </small>
              )}
              {selected.source && (
                <div className="km-origin">
                  <span>
                    <ShieldCheck size={14} />
                    {plan ? 'Verified SHA-256' : 'Upstream package'}
                  </span>
                  <code>{plan ? selected.sha256 : selected.source}</code>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <footer>
        {selected ? (
          <button type="button" disabled={!!busy} onClick={back}>
            <ArrowLeft size={15} />
            {plan ? 'Edit' : 'Back'}
          </button>
        ) : (
          <small>
            {catalog?.warnings?.length
              ? 'Discovery incomplete. Select a source for details.'
              : 'Choose a missing component to review its chart.'}
          </small>
        )}
        {!selected ? (
          <button type="button" onClick={reload} disabled={!!busy}>
            <RefreshCw size={15} />
            Refresh
          </button>
        ) : canInstall ? (
          plan ? (
            <Permit
              checks={[
                ...previewChecks,
                ...installChecks(driver, plan, resources),
              ]}
            >
              <button
                type="button"
                className="primary"
                disabled={!!busy}
                onClick={install}
              >
                <Download size={15} />
                Install chart
              </button>
            </Permit>
          ) : (
            <Permit checks={previewChecks}>
              <button
                type="submit"
                form="km-chart"
                className="primary"
                disabled={!!busy}
              >
                Review changes
                <ArrowRight size={15} />
              </button>
            </Permit>
          )
        ) : null}
      </footer>
    </div>
  )
}
