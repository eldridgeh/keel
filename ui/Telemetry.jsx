import React, {
  useState,
  useMemo,
  useLayoutEffect,
  useEffect,
  useRef,
} from 'react'
import {
  Activity,
  ArrowUpRight,
  Bell,
  Box,
  ChartNoAxesCombined,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  Clock3,
  Database,
  GitCompare,
  PauseCircle,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings2,
  Sparkles,
  SquareTerminal,
  TriangleAlert,
  Waypoints,
  X,
} from 'lucide-react'
import Wave from './Wave.jsx'
import { anyOf, checking, need, Permit, usePermission } from './Permissions.jsx'
import './Telemetry.css'

const when = (t) =>
  t && Number.isFinite(+new Date(t))
    ? new Date(t).toLocaleString()
    : 'Time unavailable'
const clock = (t) =>
  t && Number.isFinite(+new Date(t))
    ? new Date(t).toLocaleTimeString([], { hour12: false })
    : '—'
const fmt = (n) =>
  Number.isFinite(n)
    ? n.toLocaleString(undefined, { maximumSignificantDigits: 4 })
    : '—'
const json = (x) => JSON.stringify(x, null, 2)
const lineText = (value) =>
  typeof value === 'string' ? value : JSON.stringify(value)
const message = (e) => String(e?.message || e)
const colors = ['blue', 'purple', 'gold', 'green']
const sourceTabs = {
  prometheus: 'Metrics',
  victoriaMetrics: 'Metrics',
  victoriaLogs: 'Logs',
  victoriaTraces: 'Traces',
  alertmanager: 'Alerts',
}
const sourceNames = {
  victoriaMetrics: 'VictoriaMetrics',
  prometheus: 'Prometheus',
  victoriaLogs: 'VictoriaLogs',
  victoriaTraces: 'VictoriaTraces',
  alertmanager: 'Alertmanager',
}
const initial = { pending: true }
const periods = [
  [15, '15 min'],
  [60, '1 hour'],
  [360, '6 hours'],
  [1440, '24 hours'],
  [10080, '7 days'],
]

// A child dialog can replace this panel. Keep its visit in memory only while
// the parent modal is reachable. Tabs have independent snapshots and scroll.
const visits = new WeakMap()
const View = React.createContext(null)
function useSaved(key, initial) {
  const { visit } = React.useContext(View)
  const [value, set] = useState(() =>
    Object.hasOwn(visit, key) ? visit[key] : initial,
  )
  useLayoutEffect(() => {
    visit[key] = value
  }, [visit, key, value])
  return [value, set]
}

function useInvestigation(report, details) {
  const { publish, active, tab, namespace } = React.useContext(View)
  const key = JSON.stringify({
    tab,
    namespace,
    observedAt: report.time ? new Date(report.time).toISOString() : undefined,
    endpoint: report.data?.endpoint,
    source: report.data?.source,
    ...details,
  })
  useEffect(() => {
    if (active && publish) publish(JSON.parse(key))
  }, [active, key, publish])
}

function Scroll({ children }) {
  const { active, visit } = React.useContext(View)
  const ref = useRef()
  // The sheet's layout effect opens the native dialog. A hidden scroll
  // container would otherwise clamp the restored offset to zero.
  useEffect(() => {
    if (!active) return
    const area = ref.current
    area.scrollTop = visit.scroll || 0
    if (
      visit.trigger != null &&
      area.parentElement.querySelector('.kt-layer')
    ) {
      area
        .querySelectorAll('button.kt-row')
        [visit.trigger]?.focus({ preventScroll: true })
    }
  }, [active, visit])
  return (
    <div
      ref={ref}
      className="kt-scroll"
      onClickCapture={(e) => {
        const row = e.target.closest('button.kt-row')
        if (row)
          visit.trigger = [
            ...e.currentTarget.querySelectorAll('button.kt-row'),
          ].indexOf(row)
      }}
      onScroll={(e) => {
        if (active) visit.scroll = e.currentTarget.scrollTop
      }}
    >
      {children}
    </div>
  )
}

// Keep the Service's namespace separate from the workload's namespace.
// Explicit endpoints can use GET or a metadata.name-filtered LIST. Custom
// Services may advertise TLS on a nonstandard port unknown until discovery.
function serviceChecks(source, endpoint, namespace, verb = 'get') {
  const match = /^([a-z0-9-]+)\/([a-z0-9-]+):(\d+)$/.exec(endpoint || '')
  if (!match)
    return namespace
      ? anyOf(need('list', 'services'), need('list', 'services', namespace))
      : need('list', 'services')
  const [, ns, name, port] = match
  const target = source?.proxyNames?.[endpoint]
  const proxy = (id) => need(verb, 'services', ns, id, 'proxy')
  const plain = name + ':' + port
  const tls = 'https:' + plain
  return [
    anyOf(
      need('get', 'services', ns, name),
      need('list', 'services', ns, name),
    ),
    target || +port === 443
      ? proxy(target || tls)
      : anyOf(proxy(plain), proxy(tls)),
  ]
}

// Preserve the last good snapshot only for the exact same request. Never
// label a previous endpoint or time range as the current selection.
function useReport(call, args, checks = null, key = 'report') {
  const blocked = usePermission(checks)
  const signature = JSON.stringify(args)
  const [state, set] = useSaved(key, initial)
  const restored = useRef(state.key === signature && !state.pending)
  const [version, bump] = useState(0)
  const invoke = useRef(call)
  invoke.current = call
  useEffect(() => {
    if (!args || blocked) return
    if (restored.current) {
      restored.current = false
      return
    }
    let active = true
    const same = (s) => (s.key === signature ? s : initial)
    set((s) => ({ ...same(s), key: signature, pending: true, error: null }))
    invoke
      .current(args)
      .then((data) => {
        if (active)
          set({ key: signature, data, time: Date.now(), pending: false })
      })
      .catch((e) => {
        if (active)
          set((s) => ({
            ...same(s),
            key: signature,
            pending: false,
            error: message(e),
          }))
      })
    return () => {
      active = false
    }
  }, [signature, version, blocked])
  return {
    ...(blocked && blocked !== checking
      ? { error: blocked, pending: false }
      : state.key === signature
        ? state
        : initial),
    checks,
    blocked,
    reload: () => {
      if (!blocked) bump((n) => n + 1)
    },
  }
}

function Layer({ title, close, children, busy = false }) {
  const host = useRef(null)
  useEffect(() => {
    const node = host.current
    const opener = document.activeElement
    // Restore nested details after the containing sheet enters the top layer.
    node.showModal()
    return () => {
      node.close()
      if (opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [])
  return (
    <dialog
      className="kt kt-layer"
      ref={host}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault()
        e.stopPropagation()
        if (!busy) close()
      }}
    >
      <div className="kt-strip kt-head">
        <h3>{title}</h3>
        <button
          className="bare"
          aria-label="Close details"
          onClick={close}
          disabled={busy}
        >
          <X size={17} />
        </button>
      </div>
      <div className="kt-inside">{children}</div>
    </dialog>
  )
}

function Status({ report, children }) {
  const [show, set] = useState(false)
  const { data, time, error, pending, reload } = report
  const warnings = [error, ...(data?.warnings || [])].filter(Boolean)
  return (
    <div className="kt-strip kt-status">
      {warnings.length > 0 ? (
        <button className={error ? 'red' : 'gold'} onClick={() => set(true)}>
          <TriangleAlert size={14} />
          {error ? (time ? 'Stale' : 'Unavailable') : 'Partial'} ·{' '}
          {warnings.length}
        </button>
      ) : null}
      <span className="kt-cut" role="status" title={when(time)}>
        {pending
          ? time
            ? 'Refreshing…'
            : 'Loading…'
          : time
            ? 'As of ' + clock(time)
            : 'No snapshot'}
      </span>
      {children}
      <Permit checks={report.checks}>
        <button
          aria-label="Refresh data"
          title="Refresh data"
          className="bare"
          disabled={pending}
          onClick={reload}
        >
          <RefreshCw size={16} className={pending ? 'kt-spin' : ''} />
        </button>
      </Permit>
      {show && (
        <Layer title="Coverage and errors" close={() => set(false)}>
          {warnings.map((w, i) => (
            <p key={i}>{String(w)}</p>
          ))}
        </Layer>
      )}
    </div>
  )
}

function Results({ report, children }) {
  if (report.data) return children
  return (
    <div className="kt-empty" role="status">
      {report.pending ? (
        <Wave label="Reading data" />
      ) : (
        <>
          <TriangleAlert className="gold" />
          <p>{report.error}</p>
          <Permit checks={report.checks}>
            <button onClick={report.reload}>Retry</button>
          </Permit>
        </>
      )}
    </div>
  )
}

function Range({ minutes, set }) {
  return (
    <select
      aria-label="Time range"
      value={minutes}
      onChange={(e) => set(+e.target.value)}
    >
      {periods.map(([n, label]) => (
        <option key={n} value={n}>
          {label}
        </option>
      ))}
    </select>
  )
}

function Endpoint({ source, value, set, custom = false, metrics }) {
  const [edit, change] = useState(null)
  const [store, choose] = useState('')
  const selected = value || source?.endpoint || ''
  const checks =
    edit?.trim() && /^[a-z0-9-]+\/[a-z0-9-]+:\d+$/.test(edit.trim())
      ? serviceChecks(source, edit.trim())
      : null
  const blocked = usePermission(checks)
  if (custom)
    return (
      <>
        <button
          type="button"
          className="kt-target"
          aria-label="Service endpoint"
          title={selected || 'Choose a Service endpoint'}
          onClick={() => {
            change(selected)
            choose(metrics || '')
          }}
        >
          <Database size={14} />
          <span className="kt-cut">{value || 'Service'}</span>
        </button>
        {edit !== null && (
          <Layer title="Service endpoint" close={() => change(null)}>
            <form
              className="kt-edit"
              onSubmit={(e) => {
                e.preventDefault()
                if (blocked) return
                if (metrics)
                  set(
                    edit.trim() ? { source: store, endpoint: edit.trim() } : {},
                  )
                else set(edit.trim())
                change(null)
              }}
            >
              {metrics && (
                <label>
                  Metrics source
                  <select
                    value={store}
                    onChange={(e) => {
                      choose(e.target.value)
                      change('')
                    }}
                  >
                    <option value="prometheus">Prometheus</option>
                    <option value="victoriaMetrics">VictoriaMetrics</option>
                  </select>
                </label>
              )}
              {source?.endpoints?.length > 0 && (
                <label>
                  Discovered Services
                  <select
                    value={source.endpoints.includes(edit) ? edit : ''}
                    onChange={(e) => change(e.target.value)}
                  >
                    <option value="">Custom Service</option>
                    {source.endpoints.map((endpoint) => (
                      <option key={endpoint}>{endpoint}</option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Kubernetes Service
                <input
                  placeholder="namespace/service:port"
                  autoComplete="off"
                  spellCheck={false}
                  title="namespace/service:port"
                  pattern="(?:[a-z0-9]|-)+/(?:[a-z0-9]|-)+:[0-9]+"
                  value={edit}
                  onChange={(e) => change(e.target.value)}
                />
              </label>
              <small>
                Use a Service port in this cluster. Leave blank for automatic
                selection.
              </small>
              <div className="kt-strip">
                <button type="button" onClick={() => change('')}>
                  Reset
                </button>
                <Permit checks={checks}>
                  <button className="primary">Use endpoint</button>
                </Permit>
              </div>
            </form>
          </Layer>
        )}
      </>
    )
  if (!(source?.endpoints?.length > 1)) return null
  return (
    <select
      className="kt-endpoint"
      aria-label="Service endpoint"
      title={value || source.endpoint}
      value={value || source.endpoint}
      onChange={(e) => set(e.target.value)}
    >
      {source.endpoints.map((v) => (
        <option key={v}>{v}</option>
      ))}
    </select>
  )
}

function SearchBox({ value, set, placeholder = 'Filter results' }) {
  return (
    <label className="kt-search">
      <Search size={14} />
      <input
        aria-label={placeholder}
        placeholder={placeholder}
        type="search"
        value={value}
        onChange={(e) => set(e.target.value)}
      />
    </label>
  )
}

function Evidence({ ask, value }) {
  return ask ? (
    <button
      className="kt-action"
      onClick={() => ask(typeof value === 'string' ? value : json(value))}
    >
      <Sparkles size={14} />
      Ask agent
    </button>
  ) : null
}

function Samples({ source, call, nodes, close }) {
  const { namespace } = React.useContext(View)
  const [filter, setFilter] = useState(''),
    [query, setQuery] = useState('')
  const [endpoint, set] = useState(source.endpoint),
    [node, pick] = useState(''),
    [cadvisor, toggle] = useState(false)
  const server = source.id === 'metricsServer',
    kubelet = source.id === 'kubelet'
  const [pods, view] = useState(true)
  const podMetrics = need('list', 'pods.metrics.k8s.io', namespace)
  const nodeMetrics = need('list', 'nodes.metrics.k8s.io')
  const podReason = usePermission(server ? podMetrics : null)
  const nodeReason = usePermission(server ? nodeMetrics : null)
  const checks = server
    ? pods
      ? podMetrics
      : nodeMetrics
    : kubelet
      ? [
          !node && need('list', 'nodes'),
          need('get', 'nodes', '', node || nodes[0], 'proxy'),
        ]
      : serviceChecks(source, endpoint, namespace)
  const report = useReport(
    call,
    server
      ? { op: pods ? 'metrics' : 'nodeMetrics' }
      : {
          op: 'telemetry.samples',
          source: cadvisor ? 'cadvisor' : source.id,
          query,
          endpoint,
          node,
          limit: 250,
        },
    checks,
  )
  const lines = server
    ? (report.data || [])
        .flatMap((o) =>
          (o.containers || [o]).map((c) =>
            [
              o.metadata.namespace,
              o.metadata.name,
              c.name,
              null,
              'CPU ' + (c.usage?.cpu || '—'),
              'memory ' + (c.usage?.memory || '—'),
            ]
              .filter(Boolean)
              .join(' · '),
          ),
        )
        .filter((s) => s.toLowerCase().includes(query.toLowerCase()))
    : report.data?.lines
  return (
    <Layer title={source.name} close={close}>
      <div className="kt-page">
        <form
          className="kt-tools"
          onSubmit={(e) => {
            e.preventDefault()
            if (report.blocked) return
            if (query === filter) report.reload()
            else setQuery(filter)
          }}
        >
          {server && (
            <select
              aria-label="Metrics kind"
              value={pods ? 'pods' : 'nodes'}
              onChange={(e) => view(e.target.value === 'pods')}
            >
              <option value="pods" disabled={!!podReason} title={podReason}>
                Pods
              </option>
              <option value="nodes" disabled={!!nodeReason} title={nodeReason}>
                Nodes
              </option>
            </select>
          )}
          {kubelet ? (
            <>
              <select
                aria-label="Kubelet metrics"
                value={cadvisor ? 'c' : 'k'}
                onChange={(e) => toggle(e.target.value === 'c')}
              >
                <option value="k">Kubelet</option>
                <option value="c">cAdvisor</option>
              </select>
              <select
                className="kt-endpoint"
                aria-label="Node"
                value={node}
                onChange={(e) => pick(e.target.value)}
              >
                <option value="">Default node</option>
                {nodes.map((n) => (
                  <option key={n}>{n}</option>
                ))}
              </select>
            </>
          ) : (
            <Endpoint source={source} value={endpoint} set={set} />
          )}
          <SearchBox
            value={filter}
            set={setFilter}
            placeholder="Filter samples"
          />
          <Permit checks={checks}>
            <button>Filter</button>
          </Permit>
        </form>
        <div className="kt-scroll">
          <Results report={report}>
            <small>
              {report.data?.endpoint} {lines?.length} samples
            </small>
            <pre>{lines?.join('\n') || 'No matching samples'}</pre>
          </Results>
        </div>
        <Status report={report} />
      </div>
    </Layer>
  )
}

function Sources({ report, call, open, go }) {
  const [detail, inspect] = useSaved('sourceDetail', null)
  useInvestigation(report, { source: detail?.id, endpoint: detail?.endpoint })
  const list = report.data?.sources || []
  const groups = [
    [
      'Live measurements',
      ['metricsServer', 'nodeExporter', 'kubeStateMetrics', 'kubelet'],
    ],
    ['History and alerts', Object.keys(sourceTabs)],
  ]
  return (
    <div className="kt-page">
      <div className="kt-strip kt-tools">
        <b className="kt-cut">
          {report.data
            ? list.filter((s) => s.status === 'ready').length +
              ' of ' +
              list.length +
              ' ready'
            : 'Discovering sources'}
        </b>
        <button className="kt-action" onClick={() => go('setup')}>
          <Settings2 size={15} />
          Set up monitoring
        </button>
      </div>
      <Scroll>
        <Results report={report}>
          <div className="kt-sources">
            {groups.map(([title, ids]) => (
              <section key={title}>
                <h4>{title}</h4>
                {ids
                  .map((id) => list.find((s) => s.id === id))
                  .filter(Boolean)
                  .map((s) => {
                    const active = s.status === 'ready'
                    const Mark = active
                      ? CheckCircle2
                      : s.status === 'missing'
                        ? CircleDashed
                        : CircleAlert
                    return (
                      <button
                        key={s.id}
                        className="kt-row kt-source"
                        onClick={() =>
                          active && sourceTabs[s.id]
                            ? open(sourceTabs[s.id], s.id)
                            : inspect(s)
                        }
                      >
                        <Mark
                          size={17}
                          className={
                            active
                              ? 'green'
                              : s.status === 'missing'
                                ? 'muted'
                                : 'gold'
                          }
                        />
                        <span className="kt-cut">
                          <strong>
                            {s.name}
                            {s.id === 'kubelet' && !/cadvisor/i.test(s.name)
                              ? ' / cAdvisor'
                              : ''}
                          </strong>
                          <small title={s.detail || s.endpoint}>
                            {s.status === 'empty'
                              ? s.detail
                              : s.endpoint || s.detail || 'No endpoint'}
                          </small>
                        </span>
                        <span className={active ? 'green' : 'muted'}>
                          {s.status}
                        </span>
                        <ChevronRight size={14} />
                      </button>
                    )
                  })}
              </section>
            ))}
          </div>
        </Results>
      </Scroll>
      <Status report={report} />
      {detail &&
        (detail.status === 'ready' ||
        (detail.status === 'empty' && !sourceTabs[detail.id]) ? (
          <Samples
            source={detail}
            nodes={report.data.nodes || []}
            call={call}
            close={() => inspect(null)}
          />
        ) : (
          <Layer title={detail.name} close={() => inspect(null)}>
            <p>{detail.detail || detail.status}</p>
            <code>{detail.endpoint}</code>
            <div className="kt-tools">
              <button onClick={() => go('setup')}>Set up monitoring</button>
              {sourceTabs[detail.id] && (
                <button
                  onClick={() => {
                    inspect(null)
                    open(sourceTabs[detail.id], detail.id)
                  }}
                >
                  Open {sourceTabs[detail.id]}
                </button>
              )}
            </div>
          </Layer>
        ))}
    </div>
  )
}

function format(n, unit) {
  if (!Number.isFinite(n)) return '—'
  if (unit === 'bytes')
    return n >= 1073741824
      ? fmt(n / 1073741824) + ' GiB'
      : fmt(n / 1048576) + ' MiB'
  if (unit === 'cores' && Math.abs(n) < 1) return fmt(n * 1000) + ' mCPU'
  return fmt(n) + (unit === '%' ? '%' : unit ? ' ' + unit : '')
}

// Samples retain their timestamp spacing. A null or a gap of more than
// two regular sample intervals starts another segment.
function Chart({ series, color, inspect }) {
  const points = series.points || []
  const [selected, scrub] = useState(null)
  const graph = useMemo(() => {
    const values = points.map((p) => p[1]).filter(Number.isFinite)
    if (!values.length) return null
    const low = Math.min(...values, 0),
      high = Math.max(...values, 0)
    const steps = points
      .slice(1)
      .map(([t], i) => t - points[i][0])
      .sort((a, b) => a - b)
    const gap = 2 * steps[Math.floor(steps.length / 2)]
    const x = (t) =>
      points.length === 1
        ? 150
        : (300 * (t - points[0][0])) / (points.at(-1)[0] - points[0][0] || 1)
    const y = (v) => 61 - ((v - low) * 56) / (high - low || 1)
    let d = ''
    points.forEach(([t, v], i) => {
      if (!Number.isFinite(v)) return
      d +=
        (i && Number.isFinite(points[i - 1][1]) && t - points[i - 1][0] <= gap
          ? 'L'
          : 'M') +
        x(t) +
        ',' +
        y(v) +
        'h0'
    })
    return { x, y, d, peak: Math.max(...values) }
  }, [points])
  const index =
    selected == null ? points.length - 1 : Math.min(selected, points.length - 1)
  const [time, value] = points[index] || []
  const label =
    series.name ||
    Object.entries(series.labels || {})
      .map(([k, v]) => k + '=' + v)
      .join(', ') ||
    'Result'
  const unit = series.unit
  return (
    <section className="kt-chart" style={{ '--ink': 'var(--' + color + ')' }}>
      <button
        className="kt-chart-title"
        onClick={() => inspect({ ...series, name: label })}
        title={label}
      >
        <strong className="kt-cut">{label}</strong>
        <ArrowUpRight size={14} />
      </button>
      <div className="kt-strip">
        <b>{format(value, unit)}</b>
        <small>{clock(time)}</small>
      </div>
      {graph ? (
        <>
          <div className="kt-plot">
            <svg
              aria-hidden="true"
              viewBox="0 0 300 66"
              preserveAspectRatio="none"
            >
              {[5, 33, 61].map((y) => (
                <path
                  key={y}
                  d={'M0,' + y + 'H300'}
                  stroke="var(--line)"
                  strokeDasharray="3 3"
                />
              ))}
              <path
                d={graph.d}
                fill="none"
                stroke="var(--ink)"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d={'M' + graph.x(time) + ',0v66'}
                stroke="var(--mut)"
                vectorEffect="non-scaling-stroke"
              />
              {Number.isFinite(value) && (
                <circle
                  cx={graph.x(time)}
                  cy={graph.y(value)}
                  r="3"
                  fill="var(--ink)"
                />
              )}
            </svg>
            <input
              type="range"
              aria-label={label + ' samples'}
              aria-valuetext={when(time) + ' ' + format(value, unit)}
              min={0}
              max={points.length - 1}
              value={index}
              onChange={(e) => scrub(+e.target.value)}
              onBlur={() => scrub(null)}
            />
          </div>
          <small className="kt-strip">
            <span>{clock(points[0][0])}</span>
            <span>Peak {format(graph.peak, unit)}</span>
          </small>
        </>
      ) : (
        <div className="kt-no-data">No samples</div>
      )}
    </section>
  )
}

function Charts({ series }) {
  const [detail, inspect] = useState(null),
    [page, pick] = useState(0)
  const size = 12,
    start =
      Math.min(page, Math.max(0, Math.ceil(series.length / size) - 1)) * size
  return (
    <>
      {series.length > size && (
        <div className="kt-strip">
          <button disabled={!start} onClick={() => pick(start / size - 1)}>
            Previous
          </button>
          <small>
            {start + 1}–{Math.min(start + size, series.length)} of{' '}
            {series.length}
          </small>
          <button
            disabled={start + size >= series.length}
            onClick={() => pick(start / size + 1)}
          >
            Next
          </button>
        </div>
      )}
      <div className="kt-charts">
        {series.slice(start, start + size).map((s, i) => (
          <Chart
            key={start + i}
            series={s}
            color={colors[i % 4]}
            inspect={inspect}
          />
        ))}
      </div>
      {detail && (
        <Layer title="Metric samples" close={() => inspect(null)}>
          <b>{detail.name}</b>
          <pre>
            {detail.points
              .map(([t, v]) => when(t) + '   ' + format(v, detail.unit))
              .join('\n')}
          </pre>
        </Layer>
      )}
    </>
  )
}

// Publish only executed queries. LogsQL accepts arbitrary free text, while
// PromQL label values can be credentials or identifiers. Keep presets intact.
function querySummary(query, logs, examples) {
  if (Object.values(examples).includes(query)) return query
  if (logs) return 'Custom LogsQL (search values omitted)'
  const masked = query
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`/g, '…')
    .replace(/#[^\n]*/g, '')
    .trim()
  return /["'`]|bearer|password|secret|token|api[_-]?key/i.test(masked)
    ? 'Custom metrics query (values omitted)'
    : masked.slice(0, 600)
}
function Query({
  call,
  scope,
  sources,
  logs = false,
  selected,
  setSource,
  ask,
}) {
  const ns = scope.namespace
  const source = logs
    ? 'victoriaLogs'
    : selected ||
      ['ready', 'empty']
        .map((status) =>
          ['victoriaMetrics', 'prometheus'].find((id) =>
            sources.some((s) => s.id === id && s.status === status),
          ),
        )
        .find(Boolean) ||
      'prometheus'
  const service = sources.find((s) => s.id === source)
  const [override, setOverride] = useSaved('endpoint', {}),
    [minutes, setMinutes] = useSaved('minutes', 60)
  const endpoint = override.source === source ? override.value : ''
  const setEndpoint = (value) => setOverride({ source, value })
  const namespaceFilter = ns
    ? [
        'namespace',
        'kubernetes.pod_namespace',
        'k8s.namespace.name',
        'kubernetes.namespace',
        'kubernetes.namespace_name',
      ]
        .map((f) => f + ':=' + JSON.stringify(ns))
        .join(' OR ')
    : ''
  const examples = logs
    ? {
        ...(namespaceFilter ? { Namespace: namespaceFilter } : {}),
        'All logs': '*',
        Errors: namespaceFilter
          ? '(' + namespaceFilter + ') AND (error OR exception)'
          : 'error OR exception',
      }
    : {
        'Scrape health': 'up',
        'CPU cores':
          'sum by (namespace, pod) (rate(container_cpu_usage_seconds_total{container!="",container!="POD"' +
          (ns ? ',namespace=' + JSON.stringify(ns) : '') +
          '}[5m]))',
        'Working set':
          'sum by (namespace, pod) (container_memory_working_set_bytes{container!="",container!="POD"' +
          (ns ? ',namespace=' + JSON.stringify(ns) : '') +
          '})',
        'Node memory': 'node_memory_MemAvailable_bytes',
        'Pod restarts':
          'sum by (namespace, pod) (increase(kube_pod_container_status_restarts_total' +
          (ns ? '{namespace=' + JSON.stringify(ns) + '}' : '') +
          '[15m]))',
      }
  const [query, run] = useSaved('query', Object.values(examples)[0]),
    [draft, edit] = useSaved('draft', query)
  const [entry, show] = useSaved('entry', null)
  const selectedEndpoint = endpoint || service?.endpoint || ''
  const report = useReport(
    call,
    {
      op: logs ? 'telemetry.logs' : 'telemetry.range',
      query,
      minutes,
      source,
      endpoint: selectedEndpoint,
      limit: 200,
    },
    serviceChecks(service, selectedEndpoint, ns),
  )
  const evidence = {
    source,
    minutes,
    query: querySummary(query, logs, examples),
    endpoint: report.data?.endpoint || endpoint || service?.endpoint,
    incidentTime: entry?.time,
    pod: entry?.fields?.['k8s.pod.name'] || entry?.fields?.pod,
  }
  useInvestigation(report, evidence)
  const rows = logs ? report.data?.entries : report.data?.series
  const language = logs
    ? 'LogsQL'
    : source === 'prometheus'
      ? 'PromQL'
      : 'MetricsQL'
  const submit = () => {
    if (report.blocked) return
    if (query === draft.trim()) report.reload()
    else run(draft.trim())
  }
  return (
    <div className="kt-page">
      <div className="kt-tools">
        {logs ? (
          <b>VictoriaLogs</b>
        ) : (
          <select
            aria-label="Metrics source"
            value={source}
            onChange={(e) => {
              setSource(e.target.value)
              setOverride({})
            }}
          >
            {['victoriaMetrics', 'prometheus'].map((v) => (
              <option key={v} value={v}>
                {sourceNames[v]}
              </option>
            ))}
          </select>
        )}
        <Endpoint custom source={service} value={endpoint} set={setEndpoint} />
        <select
          aria-label="Query presets"
          value=""
          onChange={(e) => edit(e.target.value)}
        >
          <option value="" disabled>
            Presets
          </option>
          {Object.entries(examples).map(([k, v]) => (
            <option key={k} value={v}>
              {k}
            </option>
          ))}
        </select>
        <Range minutes={minutes} set={setMinutes} />
      </div>
      <div className="kt-command">
        <textarea
          rows="2"
          spellCheck={false}
          aria-label={language + ' query'}
          placeholder={language}
          value={draft}
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (
              (e.ctrlKey || e.metaKey) &&
              e.key === 'Enter' &&
              draft.trim() &&
              !report.pending
            ) {
              e.preventDefault()
              submit()
            }
          }}
        />
        <Permit checks={report.checks}>
          <button
            className="primary"
            disabled={!draft.trim() || report.pending}
            onClick={submit}
          >
            <Play size={14} />
            Run
          </button>
        </Permit>
      </div>
      <Scroll>
        <Results report={report}>
          <small className="kt-cut" title={query}>
            {language} · {rows?.length || 0} {logs ? 'entries' : 'series'}
            {draft.trim() !== query
              ? ' · Showing previous query'
              : ' · Scope follows query'}
          </small>
          {!rows?.length ? (
            <div className="kt-empty">No matches for the last query.</div>
          ) : logs ? (
            rows.map((row, i) => (
              <button
                className="kt-row kt-log"
                key={i}
                onClick={() => show(row)}
              >
                <time title={when(row.time)}>{clock(row.time)}</time>
                <span className="kt-cut">
                  {lineText(row.message) || '(No message)'}
                </span>
                <ChevronRight size={14} />
              </button>
            ))
          ) : (
            <Charts series={rows} />
          )}
        </Results>
      </Scroll>
      <Status report={report}>
        {report.data && <Evidence ask={ask} value={evidence} />}
      </Status>
      {entry && (
        <Layer title="Log entry" close={() => show(null)}>
          <small>{when(entry.time)}</small>
          <pre>{lineText(entry.message)}</pre>
          <Evidence ask={ask} value={entry} />
          <pre>{json(entry.fields)}</pre>
        </Layer>
      )}
    </div>
  )
}

function traceDetails(trace) {
  const spans = [...(trace.spans || [])].sort(
    (a, b) => a.startTime - b.startTime,
  )
  const first = spans[0]?.startTime || 0
  const end = spans.reduce(
    (n, s) => Math.max(s.startTime + s.duration, n),
    first,
  )
  return {
    spans,
    first,
    duration: end - first,
    operation: spans[0]?.operationName || trace.traceID,
  }
}
const ms = (us) => fmt(us / 1000) + ' ms'

function Waterfall({ trace, close, ask }) {
  const [detail, view] = useState(null)
  const { spans, first, duration, operation } = traceDetails(trace)
  const pct = (n) => (n / (duration || 1)) * 100 + '%'
  return (
    <Layer title="Trace waterfall" close={close}>
      <div className="kt-strip">
        <b className="kt-cut">{operation}</b>
        <span>{ms(duration)}</span>
      </div>
      <div className="kt-tools">
        <code>{trace.traceID}</code>
        <Evidence
          ask={ask}
          value={{
            traceID: trace.traceID,
            operation,
            duration: ms(duration),
            spans: spans.length,
          }}
        />
      </div>
      <small>
        {when(first / 1000)} · {spans.length} spans
      </small>
      {spans.map((s, i) => {
        const service =
          trace.processes?.[s.processID]?.serviceName || s.processID
        const failed = s.tags?.some(
          (t) =>
            (t.key === 'error' && String(t.value) === 'true') ||
            (t.key === 'otel.status_code' && t.value === 'ERROR'),
        )
        return (
          <button
            className="kt-row kt-span"
            key={s.spanID || i}
            onClick={() => view(s)}
          >
            <span className="kt-cut">
              <strong>{s.operationName}</strong>
              <small>{service}</small>
            </span>
            <span className="kt-water">
              <i
                style={{
                  left: pct(s.startTime - first),
                  width: pct(s.duration),
                  background: failed ? 'var(--red)' : 'var(--blue)',
                }}
              />
            </span>
            <span className={failed ? 'red' : ''}>
              {failed ? 'Error · ' : ''}
              {ms(s.duration)}
            </span>
          </button>
        )
      })}
      {detail && (
        <Layer title="Span details" close={() => view(null)}>
          <pre>{json(detail)}</pre>
        </Layer>
      )}
    </Layer>
  )
}

function Traces({ sources, call, ask, scope }) {
  const [endpoint, setEndpoint] = useSaved('endpoint', ''),
    [minutes, setMinutes] = useSaved('minutes', 60)
  const [service, pick] = useSaved('service', ''),
    [traceId, setId] = useSaved('traceId', ''),
    [draft, edit] = useSaved('draft', '')
  const [detail, view] = useSaved('detail', null)
  const target = sources.find((s) => s.id === 'victoriaTraces')
  const selected = endpoint || target?.endpoint || ''
  const checks = serviceChecks(target, selected, scope.namespace)
  const list = useReport(
    call,
    { op: 'telemetry.traces', endpoint: selected },
    checks,
    'list',
  )
  const report = useReport(
    call,
    service || traceId
      ? {
          op: 'telemetry.traces',
          service,
          traceId,
          minutes,
          endpoint: selected,
          limit: 30,
        }
      : null,
    checks,
  )
  const reading = service || traceId ? report : list
  useInvestigation(reading, {
    source: 'victoriaTraces',
    endpoint: selected,
    minutes,
    service,
    traceId:
      detail?.traceID ||
      (/^(?:[a-f0-9]{16}|[a-f0-9]{32})$/i.test(traceId) ? traceId : undefined),
  })
  const change = (id) => {
    setEndpoint(id)
    pick('')
    setId('')
    edit('')
  }
  return (
    <div className="kt-page">
      <div className="kt-tools">
        <b>VictoriaTraces</b>
        <Endpoint custom source={target} value={endpoint} set={change} />
        <select
          className="kt-endpoint"
          value={service}
          aria-label="Service"
          onChange={(e) => {
            setId('')
            edit('')
            pick(e.target.value)
          }}
        >
          <option value="">Select service</option>
          {list.data?.services?.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </select>
        <Range minutes={minutes} set={setMinutes} />
      </div>
      <form
        className="kt-tools"
        onSubmit={(e) => {
          e.preventDefault()
          if (reading.blocked) return
          if (traceId === draft.trim()) report.reload()
          else {
            pick('')
            setId(draft.trim())
          }
        }}
      >
        <SearchBox value={draft} set={edit} placeholder="Trace ID" />
        <Permit checks={checks}>
          <button disabled={!draft.trim()}>Find trace</button>
        </Permit>
      </form>
      <Scroll>
        <Results report={reading}>
          {!traceId && !service ? (
            <div className="kt-empty">
              <Waypoints size={23} />
              {list.data?.services?.length
                ? 'Choose a service or enter a trace ID.'
                : 'No services returned. Search by trace ID.'}
            </div>
          ) : !reading.data?.traces?.length ? (
            <div className="kt-empty">No traces found</div>
          ) : (
            reading.data?.traces.map((trace) => {
              const { first, operation, duration, spans } = traceDetails(trace)
              return (
                <button
                  className="kt-row"
                  key={trace.traceID}
                  onClick={() => view(trace)}
                >
                  <Waypoints size={17} />
                  <span className="kt-cut">
                    <strong>{operation}</strong>
                    <small>
                      {when(first / 1000)} · {spans.length} spans ·{' '}
                      {trace.traceID}
                    </small>
                  </span>
                  <b>{ms(duration)}</b>
                  <ChevronRight size={14} />
                </button>
              )
            })
          )}
        </Results>
      </Scroll>
      <Status report={reading} />
      {detail && (
        <Waterfall trace={detail} ask={ask} close={() => view(null)} />
      )}
    </div>
  )
}

function Silence({
  alert,
  silence,
  call,
  namespace,
  endpoint,
  checks,
  close,
  notify,
  refresh,
}) {
  const [labels, edit] = useState(json(alert?.labels || {})),
    [minutes, duration] = useState(60)
  const [comment, note] = useState(''),
    [createdBy, author] = useState(''),
    [busy, pending] = useState(false)
  const blocked = usePermission(checks)
  async function save(e) {
    e.preventDefault()
    if (busy || blocked || !endpoint) return
    pending(true)
    try {
      if (!silence) {
        let data
        try {
          data = JSON.parse(labels)
        } catch {
          throw Error('Enter exact label matches as a JSON object.')
        }
        if (
          !data ||
          typeof data !== 'object' ||
          Array.isArray(data) ||
          !Object.keys(data).length ||
          Object.values(data).some((v) => typeof v !== 'string')
        )
          throw Error('Supply at least one label with a text value.')
      }
      await call(
        silence
          ? {
              namespace,
              op: 'telemetry.expire',
              silenceId: silence.id,
              endpoint,
            }
          : {
              namespace,
              op: 'telemetry.silence',
              labels,
              minutes: +minutes,
              comment: comment.trim(),
              createdBy: createdBy.trim(),
              endpoint,
            },
      )
      notify(silence ? 'Silence expired' : 'Silence created')
      close()
      refresh()
    } catch (error) {
      notify(message(error), true)
    } finally {
      pending(false)
    }
  }
  return (
    <Layer
      busy={busy}
      title={silence ? 'Expire silence' : 'New silence'}
      close={close}
    >
      <form className="kt-edit" onSubmit={save}>
        <small>{endpoint || 'Alertmanager'}</small>
        {silence ? (
          <>
            <b>{silence.comment}</b>
            <pre>{json(silence.matchers)}</pre>
            <p>
              End this silence now? Matching alerts may resume notifications.
            </p>
          </>
        ) : (
          <>
            <label>
              Exact label matches · JSON
              <textarea
                spellCheck={false}
                required
                rows="5"
                value={labels}
                onChange={(e) => edit(e.target.value)}
              />
            </label>
            <label>
              Duration in minutes
              <input
                type="number"
                min="1"
                max="1440"
                required
                value={minutes}
                onChange={(e) => duration(e.target.value)}
              />
            </label>
            <label>
              Created by
              <input
                required
                value={createdBy}
                onChange={(e) => author(e.target.value)}
              />
            </label>
            <label>
              Comment
              <input
                required
                value={comment}
                onChange={(e) => note(e.target.value)}
              />
            </label>
          </>
        )}
        <div className="kt-strip">
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <Permit checks={checks}>
            <button
              className={silence ? 'destructive' : 'primary'}
              disabled={
                busy ||
                !endpoint ||
                (!silence && (!createdBy.trim() || !comment.trim()))
              }
            >
              {silence ? 'Expire silence' : 'Create silence'}
            </button>
          </Permit>
        </div>
      </form>
    </Layer>
  )
}

function Alerts({ call, scope, notify, sources, ask }) {
  const source = sources.find((s) => s.id === 'alertmanager')
  const [endpoint, setEndpoint] = useSaved('endpoint', ''),
    [global, all] = useSaved('global', false)
  const [silences, switchTo] = useSaved('silences', false),
    [filter, find] = useSaved('filter', '')
  const [detail, view] = useSaved('detail', null),
    [edit, form] = useSaved('edit', null)
  const namespace = global ? '' : scope.namespace
  const selected = endpoint || source?.endpoint
  const report = useReport(
    call,
    {
      op: 'telemetry.alerts',
      namespace,
      endpoint: selected,
    },
    serviceChecks(source, selected, namespace),
  )
  const target = report.data?.endpoint || selected
  const create = serviceChecks(source, target, namespace, 'create')
  // Expiration in a namespace reads the existing silence to check its matchers.
  const expire = [
    namespace && serviceChecks(source, target, namespace),
    serviceChecks(source, target, namespace, 'delete'),
  ].flat()
  useInvestigation(report, {
    source: 'alertmanager',
    endpoint: selected,
    namespace,
    filter: silences ? 'Silences' : 'Alerts',
    pod: detail?.labels?.pod,
    incidentTime: detail?.startsAt,
  })
  const rows = (report.data?.[silences ? 'silences' : 'alerts'] || []).filter(
    (row) => json(row).toLowerCase().includes(filter.toLowerCase()),
  )
  const start = () =>
    form({ alert: { labels: namespace ? { namespace } : {} } })
  return (
    <div className="kt-page">
      <div className="kt-tools">
        <Endpoint source={source} value={selected} set={setEndpoint} />
        {scope.namespace && (
          <select
            aria-label="Alert scope"
            value={namespace}
            onChange={(e) => all(!e.target.value)}
          >
            <option value={scope.namespace}>{scope.namespace}</option>
            <option value="">All namespaces</option>
          </select>
        )}
        <SearchBox
          placeholder="Filter alerts and silences"
          value={filter}
          set={find}
        />
        <Permit checks={create}>
          <button
            disabled={report.pending || !target}
            title={!target ? 'No Alertmanager endpoint selected' : undefined}
            onClick={start}
          >
            <Plus size={14} />
            New silence
          </button>
        </Permit>
      </div>
      <div className="kt-tools">
        {['Alerts', 'Silences'].map((title, i) => (
          <button
            key={title}
            aria-pressed={silences === !!i}
            onClick={() => switchTo(!!i)}
          >
            {title} · {report.data?.[title.toLowerCase()]?.length ?? '—'}
          </button>
        ))}
      </div>
      <Scroll>
        <Results report={report}>
          {!rows.length ? (
            <div className="kt-empty">
              <Bell size={22} />
              No matching {silences ? 'silences' : 'alerts'}
            </div>
          ) : (
            rows.map((r, i) => {
              const Mark = silences ? PauseCircle : Bell
              return (
                <button
                  className="kt-row"
                  key={r.id || r.fingerprint || i}
                  onClick={() => view(r)}
                >
                  <Mark
                    size={17}
                    className={
                      silences
                        ? 'muted'
                        : r.labels?.severity === 'critical'
                          ? 'red'
                          : 'gold'
                    }
                  />
                  <span className="kt-cut">
                    <strong>
                      {silences ? r.comment : r.labels?.alertname || 'Alert'}
                    </strong>
                    <small>
                      {silences
                        ? 'Ends ' + when(r.endsAt)
                        : r.annotations?.summary ||
                          r.labels?.instance ||
                          when(r.startsAt)}
                    </small>
                  </span>
                  <span>{r.status?.state || r.labels?.severity}</span>
                  <ChevronRight size={14} />
                </button>
              )
            })
          )}
        </Results>
      </Scroll>
      <Status report={report} />
      {detail && (
        <Layer
          title={silences ? 'Silence details' : 'Alert details'}
          close={() => view(null)}
        >
          <div className="kt-tools">
            {(!silences || detail.status?.state !== 'expired') && (
              <Permit checks={silences ? expire : create}>
                <button
                  disabled={!target}
                  onClick={() =>
                    form(silences ? { silence: detail } : { alert: detail })
                  }
                >
                  {silences ? 'Expire silence' : 'Silence alert'}
                </button>
              </Permit>
            )}
            <Evidence ask={ask} value={detail} />
          </div>
          <pre>{json(detail)}</pre>
        </Layer>
      )}
      {edit && (
        <Silence
          {...edit}
          namespace={namespace}
          endpoint={target}
          checks={edit.silence ? expire : create}
          call={call}
          notify={notify}
          refresh={() => {
            view(null)
            report.reload()
          }}
          close={() => form(null)}
        />
      )}
    </div>
  )
}

const incidentMarks = {
  event: [Activity, 'blue'],
  warning: [TriangleAlert, 'gold'],
  restart: [RotateCcw, 'red'],
  rollout: [GitCompare, 'purple'],
  config: [Settings2, 'purple'],
  log: [SquareTerminal, 'blue'],
  throttle: [ChartNoAxesCombined, 'gold'],
}
function Timeline({ call, obj, scope, openResource, ask }) {
  const [minutes, set] = useSaved('minutes', 60)
  const [target, select] = useSaved('target', {})
  const [filter, pick] = useSaved('filter', ''),
    [query, search] = useSaved('query', '')
  const [detail, inspect] = useSaved('detail', null),
    [podsVisible, toggle] = useSaved('podsVisible', false)
  const report = useReport(
    call,
    {
      op: 'telemetry.investigate',
      minutes,
      uid: obj?.metadata?.uid,
      ...target,
    },
    scope.kind && need('get', scope.kind, scope.namespace, scope.name),
  )
  const { data } = report
  const pods = data?.pods || []
  const pod =
    detail?.pod || (obj?.kind === 'Pod' ? obj.metadata.name : undefined)
  useInvestigation(report, {
    minutes,
    filter,
    ...target,
    pod,
    podUid: pods.find((p) => p.name === pod)?.uid,
    incidentTime: detail?.time,
    incidentType: detail?.type,
  })
  const incidents = useMemo(
    () =>
      [...(data?.timeline || [])].sort(
        (a, b) => Date.parse(b.time) - Date.parse(a.time),
      ),
    [data],
  )
  const rows = incidents.filter(
    (r) =>
      (!filter || r.type === filter) &&
      [r.title, r.detail, r.pod]
        .join(' ')
        .toLowerCase()
        .includes(query.toLowerCase()),
  )
  const link = (pod) => openResource('pods', pod, scope.namespace)
  const listPods = need('list', 'pods', scope.namespace)
  return (
    <div className="kt-page">
      <div className="kt-tools">
        <Range minutes={minutes} set={set} />
        <Endpoint
          custom
          metrics={target.source || data?.source || 'prometheus'}
          value={target.endpoint}
          source={data}
          set={select}
        />
        <select
          value={filter}
          aria-label="Incident type"
          onChange={(e) => pick(e.target.value)}
        >
          <option value="">All signals</option>
          {Object.keys(incidentMarks).map((k) => (
            <option key={k} value={k}>
              {k[0].toUpperCase() + k.slice(1)}
            </option>
          ))}
        </select>
        <SearchBox
          value={query}
          set={search}
          placeholder="Find a signal or pod"
        />
        <button disabled={!pods.length} onClick={() => toggle(true)}>
          <Box size={14} />
          Pods · {pods.length}
        </button>
      </div>
      <Scroll>
        <Results report={report}>
          {data?.series?.length > 0 && (
            <>
              <div className="kt-strip kt-caption">
                <h4>Workload history</h4>
                <small title={data.endpoint}>
                  {sourceNames[data.source] || data.source}
                </small>
              </div>
              <Charts series={data.series} />
            </>
          )}
          <div className="kt-strip kt-caption">
            <h4>Incident timeline · {rows.length}</h4>
            <small>Newest first</small>
          </div>
          {!rows.length && (
            <div className="kt-empty">
              <Clock3 />
              No matching signals in this window
            </div>
          )}
          {rows.map((r, i) => {
            const [Mark, tone] = incidentMarks[r.type] || incidentMarks.event
            return (
              <button
                className="kt-row kt-event"
                key={i}
                onClick={() => inspect(r)}
              >
                <time title={when(r.time)}>
                  {minutes >= 1440 && (
                    <small>
                      {new Date(r.time).toLocaleDateString(undefined, {
                        month: 'short',
                        day: 'numeric',
                      })}
                    </small>
                  )}
                  {clock(r.time)}
                </time>
                <span className={'kt-bead ' + tone}>
                  <Mark size={15} />
                </span>
                <span className="kt-cut">
                  <strong>{r.title}</strong>
                  <small>{[r.pod, r.detail].filter(Boolean).join(' · ')}</small>
                </span>
                <small className={'kt-kind ' + tone}>{r.type}</small>
                <ChevronRight size={14} />
              </button>
            )
          })}
        </Results>
      </Scroll>
      <Status report={report}>
        {data && (
          <Evidence
            ask={ask}
            value={{
              resource: scope.name,
              minutes,
              source: data.source,
              warnings: data.warnings,
              signals: rows.slice(0, 10),
            }}
          />
        )}
      </Status>
      {detail && (
        <Layer title={detail.title} close={() => inspect(null)}>
          <small>
            {when(detail.time)} · {detail.type}
          </small>
          <pre>{detail.detail}</pre>
          <div className="kt-tools">
            {detail.pod && pods.some((p) => p.name === detail.pod) && (
              <Permit checks={listPods}>
                <button className="kt-action" onClick={() => link(detail.pod)}>
                  {detail.pod}
                  <ArrowUpRight size={15} />
                </button>
              </Permit>
            )}
            <Evidence ask={ask} value={detail} />
          </div>
        </Layer>
      )}
      {podsVisible && (
        <Layer title="Current pods" close={() => toggle(false)}>
          {pods.map((p) => (
            <Permit key={p.name} checks={listPods}>
              <button className="kt-row" onClick={() => link(p.name)}>
                <Box size={15} />
                <span className="kt-cut">
                  <strong>{p.name}</strong>
                  <small>
                    {format(p.cpu, 'cores')} · {format(p.memory, 'bytes')} ·{' '}
                    {p.restarts ?? '—'} restarts
                  </small>
                </span>
                <ArrowUpRight size={15} />
              </button>
            </Permit>
          ))}
        </Layer>
      )}
    </div>
  )
}

const tabs = {
  Sources: Database,
  Metrics: Activity,
  Logs: SquareTerminal,
  Traces: Waypoints,
  Alerts: Bell,
}
function Monitoring(props) {
  const [tab, select] = useSaved('tab', 'Sources')
  const [visited, keep] = useSaved('visited', { Sources: true })
  const [backend, setBackend] = useSaved('backend', '')
  const { visit } = React.useContext(View)
  const report = useReport(props.call, { op: 'telemetry.discover' })
  const [lastRefresh, remember] = useSaved('lastRefresh', props.version)
  useEffect(() => {
    if (lastRefresh !== props.version) {
      remember(props.version)
      report.reload()
    }
  }, [lastRefresh, props.version])
  function open(title, id) {
    if (title === 'Metrics' && id) setBackend(id)
    keep((v) => ({ ...v, [title]: true }))
    select(title)
  }
  const shared = { ...props, sources: report.data?.sources || [] }
  return (
    <>
      <div className="kt-tabs" role="group" aria-label="Monitoring views">
        {Object.entries(tabs).map(([name, Icon]) => (
          <button
            key={name}
            aria-pressed={tab === name}
            onClick={() => open(name)}
          >
            <Icon size={15} />
            {name}
          </button>
        ))}
      </div>
      {Object.keys(visited).map((name) => (
        <View.Provider
          key={name}
          value={{
            visit: visit.views[name],
            tab: name,
            active: name === tab,
            publish: props.publish,
            namespace: props.scope.namespace,
          }}
        >
          <div className="kt-view" hidden={name !== tab}>
            {name === 'Sources' ? (
              <Sources
                report={report}
                call={props.call}
                open={open}
                go={props.go}
              />
            ) : name === 'Metrics' ? (
              <Query {...shared} selected={backend} setSource={setBackend} />
            ) : name === 'Logs' ? (
              <Query {...shared} logs />
            ) : name === 'Traces' ? (
              <Traces {...shared} />
            ) : (
              <Alerts {...shared} />
            )}
          </div>
        </View.Provider>
      ))}
    </>
  )
}

function Session({ scopeKey, ...props }) {
  const { modal, scope, publish } = props
  const [visit] = useState(() => {
    const previous = visits.get(modal)
    return previous?.scopeKey === scopeKey
      ? previous
      : {
          scopeKey,
          views: Object.fromEntries(
            Object.keys(tabs).map((name) => [name, {}]),
          ),
        }
  })
  useLayoutEffect(() => {
    if (modal) visits.set(modal, visit)
  }, [modal, visit])
  return (
    <View.Provider
      value={{
        visit,
        tab: 'Timeline',
        active: true,
        publish,
        namespace: scope.namespace,
      }}
    >
      <div className="kt kt-panel">
        {props.mode === 'timeline' ? (
          <Timeline {...props} />
        ) : (
          <Monitoring {...props} />
        )}
      </div>
    </View.Provider>
  )
}

export default function Telemetry(props) {
  const { scope, obj, mode } = props
  const scopeKey = JSON.stringify([
    mode,
    scope.config,
    scope.context,
    scope.namespace,
    scope.name,
    obj?.metadata?.uid,
  ])
  return <Session key={scopeKey} {...props} scopeKey={scopeKey} />
}
