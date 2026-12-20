import { useViewVisible } from './visibility.js'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import Wave from './Wave.jsx'
import {
  anyOf,
  checking,
  need,
  Permit,
  useHelmDriver,
  usePermission,
} from './Permissions.jsx'
import { helmChecks } from './opsPermissions.js'
import { basics } from './model.js'
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Bell,
  CheckCircle2,
  CircleAlert,
  Database,
  Download,
  FileText,
  GitFork,
  History,
  List,
  LoaderCircle,
  RefreshCw,
  Server,
} from 'lucide-react'

// Retain just the target across panel navigation. The worker owns the
// operation and continues even if the user closes the sheet during install.
const targets = new Map()
const stateNames = {
  data: 'Data received',
  ready: 'Ready',
  pending: 'Pending',
  error: 'Check failed',
  install: 'Install',
  reuse: 'Reuse',
  repair: 'Repair',
}

const rbac = '.rbac.authorization.k8s.io'

// Rendering runs discovery across namespaces to avoid duplicate releases.
// The catalog and ingestion checks return partial results, so keep them
// available even if a particular discovery probe is denied.
export function chartReviewChecks(driver) {
  return [
    ...helmChecks(driver, 'releases', ''),
    need('list', 'services'),
    ...['deployments.apps', 'daemonsets.apps', 'statefulsets.apps'].map(
      (kind) => need('list', kind),
    ),
  ]
}

function pipelineReviewChecks(driver, { namespace, webhookSecret }) {
  // The preview checks ownership of every object it will reconcile.
  return [
    ...helmChecks(driver, 'releases', ''),
    need('list', 'services'),
    need('get', 'namespaces', '', namespace),
    webhookSecret && need('get', 'secrets', namespace, webhookSecret),
    need('get', 'configmaps', namespace, 'keel-pipeline'),
    need('get', 'serviceaccounts', namespace, 'keel-vmagent'),
    need('get', 'clusterroles' + rbac, '', 'keel-vmagent'),
    need('get', 'clusterrolebindings' + rbac, '', 'keel-vmagent'),
    ...['keel-vmagent', 'keel-vmalert', 'keel-otel'].flatMap((name) => [
      need('get', 'configmaps', namespace, name),
      need('get', 'services', namespace, name),
      need(
        'get',
        name === 'keel-otel' ? 'daemonsets.apps' : 'deployments.apps',
        namespace,
        name,
      ),
    ]),
  ]
}

const fallbackTypes = [
  ...basics,
  { kind: 'ClusterRole', resource: 'clusterroles' + rbac, namespaced: false },
  {
    kind: 'ClusterRoleBinding',
    resource: 'clusterrolebindings' + rbac,
    namespaced: false,
  },
  { kind: 'ServiceAccount', resource: 'serviceaccounts', namespaced: true },
]

// Check the actual render. Reused releases need no Helm writes. Repairs
// may create missing chart resources or patch existing ones. Kubernetes
// still decides hook permissions, RBAC escalation and admission at runtime.
export function installChecks(driver, plan, resources = []) {
  if (!plan) return []
  const { namespace, createNamespace, components = [plan] } = plan
  const types = [...resources, ...fallbackTypes]
  const checks = []
  if (createNamespace) checks.push(need('create', 'namespaces'))
  for (const item of components) {
    if (item.action === 'reuse') continue
    checks.push(
      ...helmChecks(
        driver,
        item.action === 'repair' ? 'upgrade' : 'install',
        namespace,
        item.release,
        item.revision,
      ),
    )
  }
  for (const item of plan.resources) {
    const group = item.apiVersion?.includes('/')
      ? item.apiVersion.split('/')[0]
      : ''
    const type = types.find(
      (t) =>
        t.kind === item.kind &&
        (!item.apiVersion ||
          t.resource.split('.').slice(1).join('.') === group),
    )
    if (!type) {
      checks.push({
        unresolved:
          'Cannot check ' +
          item.kind +
          ' “' +
          item.name +
          '” until Kubernetes discovery reports this resource.',
      })
      continue
    }
    const kind = type.resource
    const ns = type.namespaced ? item.namespace || namespace : ''
    const create = need('create', kind, ns)
    const patch = need('patch', kind, ns, item.name)
    if (item.action === 'create') {
      checks.push(create)
      continue
    }
    checks.push(need('get', kind, ns, item.name))
    if (item.action === 'patch') checks.push(patch)
    else if (item.action === 'applyNew')
      checks.push(patch, need('create', kind, ns, item.name))
    else if (item.action === 'repair') checks.push(anyOf(patch, create))
    else checks.push(create)
  }
  return checks
}

function Settings({
  draft,
  edit,
  preview,
  verify,
  verifyChecks,
  resume,
  busy,
}) {
  const update = (patch) => edit({ ...draft, ...patch })
  return (
    <div className="km-columns">
      <form
        id="km-setup"
        inert={busy}
        onSubmit={(event) => {
          event.preventDefault()
          preview()
        }}
      >
        <strong>Full monitoring setup</strong>
        <label>
          Namespace
          <input
            required
            maxLength={63}
            value={draft.namespace}
            onChange={(e) => update({ namespace: e.target.value })}
          />
        </label>
        <label className="km-check">
          <input
            type="checkbox"
            checked={draft.createNamespace}
            onChange={(e) => update({ createNamespace: e.target.checked })}
          />
          Create namespace if missing
        </label>
        <label>
          Metrics store
          <select
            value={draft.metricsStore}
            onChange={(e) => update({ metricsStore: e.target.value })}
          >
            <option value="">Automatic</option>
            <option value="victoriaMetrics">VictoriaMetrics</option>
            <option value="prometheus">Prometheus</option>
          </select>
        </label>
        <label>
          Webhook Secret name · optional
          <input
            value={draft.webhookSecret}
            autoComplete="off"
            spellCheck={false}
            disabled={draft.disableWebhook}
            placeholder="e.g. on-call-webhook"
            onChange={(e) => update({ webhookSecret: e.target.value })}
          />
        </label>
        <small>
          Use an existing Secret with a <code>url</code> key in this namespace.
          Leave blank to keep existing routing. A new Alertmanager without a
          webhook only shows alerts in the cluster.
        </small>
        <label className="km-check">
          <input
            type="checkbox"
            checked={draft.disableWebhook}
            onChange={(e) => update({ disableWebhook: e.target.checked })}
          />
          Remove Keel’s webhook
        </label>
        <div className="km-inline">
          <Permit checks={verifyChecks}>
            <button type="button" onClick={verify}>
              <RefreshCw size={14} />
              Check ingestion
            </button>
          </Permit>
          <button type="button" onClick={() => resume(false)}>
            <History size={14} />
            View last run
          </button>
        </div>
      </form>
      <section className="km-guide">
        <strong>What will run</strong>
        {[
          [
            Database,
            'Metrics',
            'vmagent scrapes node, object and kubelet metrics. Automatic uses VictoriaMetrics unless it is missing and an existing Prometheus accepts remote writes.',
          ],
          [
            FileText,
            'Logs',
            'OpenTelemetry reads pod logs on Linux nodes and forwards them to VictoriaLogs.',
          ],
          [
            GitFork,
            'Traces',
            'Point instrumented applications at the in-cluster OTLP receiver for VictoriaTraces.',
          ],
          [
            Bell,
            'Alerts',
            'vmalert evaluates rules and sends firing alerts to Alertmanager.',
          ],
        ].map(([Icon, title, text]) => (
          <div key={title}>
            <Icon size={16} />
            <div>
              <b>{title}</b>
              <small>{text}</small>
            </div>
          </div>
        ))}
        <small>
          Review checks existing installations and renders pinned charts
          locally. Keel fetches Helm on first use. Only the install action
          changes the cluster.
        </small>
      </section>
    </div>
  )
}

function Changes({ plan, inspect, busy }) {
  return (
    <>
      <div className="km-heading">
        <strong>Review changes</strong>
        <button type="button" disabled={busy} onClick={inspect}>
          <List size={15} />
          Resources ({plan.resources.length})
        </button>
      </div>
      <div className="km-rows">
        {plan.components.map((item) => (
          <div key={item.id}>
            <b>{item.name}</b>
            <small>
              {[item.release, item.version, item.endpoint]
                .filter(Boolean)
                .join(' · ')}
            </small>
            <span data-status={item.action}>
              {stateNames[item.action] || item.action}
            </span>
          </div>
        ))}
      </div>
      <div className="km-note">
        <b>Alert rules and notifications</b>
        <span>{plan.rules.join(', ')}</span>
        <span>{plan.notifications}</span>
      </div>
    </>
  )
}

function Checks({ result }) {
  return (
    <>
      <strong>
        {result.installed === false
          ? 'Setup incomplete'
          : result.installed
            ? 'Installation submitted'
            : 'Ingestion checks'}
      </strong>
      {result.installed === false && (
        <p>
          Existing changes are still in the cluster. Review the current state
          before retrying.
        </p>
      )}
      {result.installed && result.notifications && (
        <p>{result.notifications}</p>
      )}
      {!!result.completed?.length && (
        <small>
          Completed ·{' '}
          {result.installed
            ? result.completed.length +
              (result.completed.length === 1 ? ' step' : ' steps')
            : result.completed.join(', ')}
        </small>
      )}
      {!!result.checks?.length && (
        <div className="km-rows">
          {result.checks.map(({ name, status, detail }, i) => (
            <div key={i}>
              <b>{name}</b>
              <small>{detail}</small>
              <span data-status={status}>
                {['ready', 'data'].includes(status) ? (
                  <CheckCircle2 size={14} />
                ) : (
                  <CircleAlert size={14} />
                )}
                {stateNames[status] || status}
              </span>
            </div>
          ))}
        </div>
      )}
      {result.installed !== false && (
        <small>
          New stores may need time to receive data. Send spans from an
          instrumented app to check trace ingestion.
        </small>
      )}
    </>
  )
}

function Inventory({ resources, components }) {
  return (
    <>
      <strong>Resource inventory</strong>
      <small>
        Local render. Kubernetes determines the final objects at install time.
      </small>
      {components
        .filter((c) => c.sha256)
        .map((item) => (
          <div className="km-origin" key={item.id}>
            <b>
              {item.name} · {item.version} · Verified SHA-256
            </b>
            <code>{item.sha256}</code>
          </div>
        ))}
      <div className="km-inventory">
        {resources.map(({ kind, namespace, name, storage }, i) => (
          <div key={i}>
            <b>{kind}</b>
            <span>
              {[namespace, name].filter(Boolean).join('/')}
              {storage?.length ? ' · ' + [storage].flat().join(', ') : ''}
            </span>
          </div>
        ))}
      </div>
    </>
  )
}

export default function Pipeline({
  scope,
  resources,
  call,
  notify,
  refresh,
  saved,
  publish,
  close,
}) {
  const key = JSON.stringify([scope.config, scope.context])
  const [draft, edit] = useState(
    () =>
      saved.current || {
        namespace: targets.get(key) || 'monitoring',
        createNamespace: true,
        metricsStore: '',
        webhookSecret: '',
        disableWebhook: false,
      },
  )
  const [page, show] = useState('settings')
  const [plan, review] = useState()
  const [result, report] = useState()
  const [busy, wait] = useState('')
  const [paused, pause] = useState(false)
  const region = useRef()
  const positions = useRef({})
  const alive = useRef(true)
  const locked = useRef(false)
  const settings = page === 'settings'
  const inventory = page === 'inventory'
  const running = page === 'running'
  const details = page === 'result'
  const partial = details && result.installed === false
  const data = settings ? null : details || running ? result : plan
  useEffect(() => {
    // Publish only reviewed coordinates. Draft text and webhook references
    // remain private to the setup sheet.
    publish?.({
      view: 'Full monitoring setup',
      tab: page,
      namespace: data?.namespace,
      metricsStore: data?.metricsStore,
    })
  }, [page, publish, data?.namespace, data?.metricsStore])
  const request = {
    namespace: draft.namespace,
    ...(draft.metricsStore && { metricsStore: draft.metricsStore }),
    createNamespace: draft.createNamespace,
    ...(draft.disableWebhook
      ? { disableWebhook: true }
      : draft.webhookSecret
        ? { webhookSecret: draft.webhookSecret }
        : {}),
  }
  const driver = useHelmDriver()
  const verifyChecks = need(
    'get',
    'configmaps',
    draft.namespace,
    'keel-pipeline',
  )
  // Avoid reviewing the entire inventory for each character typed.
  // Never use permission decisions for a previous destination while editing.
  const targetKey = JSON.stringify([request.namespace, request.webhookSecret])
  const [settled, setSettled] = useState(targetKey)
  useEffect(() => {
    if (settled === targetKey) return
    const timer = setTimeout(() => setSettled(targetKey), 250)
    return () => clearTimeout(timer)
  }, [targetKey, settled])
  const previewChecks =
    targetKey === settled
      ? pipelineReviewChecks(driver, request)
      : [{ unresolved: checking }]
  const previewBlocked = usePermission(
    settings || partial ? previewChecks : null,
  )
  const applyChecks =
    page === 'review'
      ? [...previewChecks, ...installChecks(driver, plan, resources)]
      : []

  function navigate(next, restore = false) {
    positions.current[page] = region.current.scrollTop
    if (!restore) positions.current[next] = 0
    show(next)
  }
  function back() {
    if (settings || running) close()
    else navigate(inventory ? 'review' : 'settings', true)
  }
  useLayoutEffect(() => {
    const el = region.current
    el.scrollTop = positions.current[page] || 0
    el.focus({ preventScroll: true })
  }, [page])
  useEffect(() => {
    saved.current = draft
  }, [draft])
  useEffect(() => {
    const dialog = region.current.closest('dialog')
    const handle = (event) => {
      if (
        event.type === 'keydown' &&
        (event.key !== 'Escape' || event.isComposing)
      )
        return
      event.preventDefault()
      event.stopPropagation()
      if (!busy || running) back()
    }
    dialog.addEventListener('keydown', handle, true)
    dialog.addEventListener('cancel', handle, true)
    return () => {
      dialog.removeEventListener('keydown', handle, true)
      dialog.removeEventListener('cancel', handle, true)
    }
  }, [busy, page])

  async function task(label, action) {
    if (locked.current) return
    locked.current = true
    wait(label)
    try {
      await action()
    } catch (error) {
      if (alive.current) notify(error, true)
    } finally {
      locked.current = false
      if (alive.current) wait('')
    }
  }
  function receive(job) {
    if (!alive.current) return
    report(job)
    if (job.done) {
      navigate('result')
      refresh()
    } else if (!running) navigate('running')
  }

  // Return to the running job after navigating away. Polling is read-only.
  // Losing a status request must never cause a second install.
  const resume = (silent) =>
    task('Checking setup', async () => {
      const job = await call({
        op: 'pipeline.status',
        namespace: draft.namespace,
      })
      if (!alive.current) return
      if (!job) {
        if (!silent)
          notify(
            'No recent setup in this namespace. Check ingestion to inspect a previous installation.',
          )
        return
      }
      targets.set(key, draft.namespace)
      edit((d) => ({
        ...d,
        metricsStore: job.metricsStore || d.metricsStore,
        createNamespace: job.createNamespace ?? d.createNamespace,
        disableWebhook: job.disableWebhook ?? d.disableWebhook,
        webhookSecret: job.webhookSecret ?? d.webhookSecret,
      }))
      receive(job)
    })
  useEffect(() => {
    alive.current = true
    if (draft.namespace === targets.get(key)) resume(true)
    return () => {
      alive.current = false
    }
  }, [])
  const visible = useViewVisible()
  useEffect(() => {
    if (!running || paused || !visible) return
    const timer = setTimeout(async () => {
      try {
        const job = await call({
          op: 'pipeline.status',
          namespace: draft.namespace,
          operationId: result.operationId,
        })
        if (!job)
          throw Error('Setup status expired. Check ingestion before retrying.')
        receive(job)
      } catch (error) {
        if (!alive.current) return
        pause(true)
        notify(error, true)
      }
    }, 1200)
    return () => clearTimeout(timer)
  }, [result, running, paused, visible])

  const preview = () => {
    if (previewBlocked) return
    return task('Rendering plan', async () => {
      const plan = await call({ op: 'pipeline.preview', ...request })
      if (!alive.current) return
      review(plan)
      navigate('review')
    })
  }
  const install = () =>
    task('Starting setup', async () => {
      targets.set(key, draft.namespace)
      const job = await call({
        op: 'pipeline.install',
        ...request,
        confirmation: plan.confirmation,
      })
      receive(job)
    })
  const verify = () =>
    task('Checking data', async () => {
      const checks = await call({
        op: 'pipeline.verify',
        namespace: draft.namespace,
      })
      if (!alive.current) return
      report({ ...checks, context: scope.context, namespace: draft.namespace })
      if (checks.metricsStore)
        edit({ ...draft, metricsStore: checks.metricsStore })
      if (!details) navigate('result')
    })
  return (
    <div className="km" aria-busy={!!busy}>
      <div className="km-top">
        <span title={scope.context + ' / ' + draft.namespace}>
          <Server size={14} />
          {settings || running || inventory
            ? scope.context + ' / ' + draft.namespace
            : details
              ? 'Monitoring status'
              : 'Installation plan'}
        </span>
        {(busy || (running && !paused)) && (
          <span role="status">
            <LoaderCircle className="km-spin" size={14} />
            {busy || 'Installing'}
          </span>
        )}
      </div>
      <div className="km-scroll" ref={region} tabIndex={-1}>
        <div key={page} className="km-page">
          {settings ? (
            <Settings
              {...{ draft, edit, preview, verify, verifyChecks, resume }}
              busy={!!busy}
            />
          ) : running ? (
            <>
              <strong>Installing monitoring</strong>
              <p role="status">
                {paused
                  ? 'Status unavailable. The installation may still be running.'
                  : result.step}
              </p>
              <small>
                Setup continues in the worker. Reopen full monitoring setup to
                check progress.
              </small>
              {!result.completed.length && !paused && (
                <Wave compact label="Installing monitoring" />
              )}
              {result.completed.map((item, i) => (
                <span key={i}>
                  <CheckCircle2 size={14} className="green" /> {item}
                </span>
              ))}
            </>
          ) : inventory ? (
            <Inventory
              resources={plan.resources}
              components={plan.components}
            />
          ) : (
            <>
              <div className="km-heading">
                <span>
                  <Activity size={17} />
                  <strong>
                    {data.context || scope.context} /{' '}
                    {data.namespace || draft.namespace}
                  </strong>
                </span>
                {!details && (
                  <small>
                    {draft.createNamespace
                      ? 'May create namespace'
                      : 'Existing namespace only'}
                  </small>
                )}
              </div>
              {details && <Checks result={result} />}
              {data.warnings?.map((warning, i) => (
                <p className="km-warning" key={i}>
                  {warning}
                </p>
              ))}
              {!details && (
                <Changes
                  plan={plan}
                  busy={!!busy}
                  inspect={() => navigate('inventory')}
                />
              )}
              {!partial && data.otlp && (
                <div className="km-note">
                  <b>OTLP · in-cluster trace endpoint</b>
                  <code>OTEL_EXPORTER_OTLP_ENDPOINT={data.otlp}</code>
                  <code>OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf</code>
                  <small>For the trace-specific URL, append /v1/traces.</small>
                </div>
              )}
            </>
          )}
        </div>
      </div>
      <footer>
        <button type="button" disabled={!!busy} onClick={back}>
          <ArrowLeft size={15} />
          {settings || running || inventory ? 'Back' : 'Edit'}
        </button>
        {settings ? (
          <Permit checks={previewChecks}>
            <button
              type="submit"
              form="km-setup"
              className="primary"
              disabled={!!busy}
            >
              Review changes
              <ArrowRight size={15} />
            </button>
          </Permit>
        ) : running ? (
          paused && <button onClick={() => pause(false)}>Check progress</button>
        ) : inventory ? null : partial ? (
          <Permit checks={previewChecks}>
            <button className="primary" disabled={!!busy} onClick={preview}>
              Review again
              <ArrowRight size={15} />
            </button>
          </Permit>
        ) : details ? (
          <Permit checks={verifyChecks}>
            <button disabled={!!busy} onClick={verify}>
              <RefreshCw size={15} />
              Check ingestion
            </button>
          </Permit>
        ) : (
          <Permit checks={applyChecks}>
            <button className="primary" disabled={!!busy} onClick={install}>
              <Download size={15} />
              Install monitoring
            </button>
          </Permit>
        )}
      </footer>
    </div>
  )
}
