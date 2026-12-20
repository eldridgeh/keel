import { useViewVisible } from './visibility.js'
import React, {
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
} from 'react'
import {
  ArrowUpRight,
  Box,
  Boxes,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  CircleDashed,
  Clock3,
  Cpu,
  GitCompare,
  HardDrive,
  Network,
  RotateCcw,
  Sparkles,
  TerminalSquare,
  X,
} from 'lucide-react'
import { Permit, need, usePermission, checking } from './Permissions.jsx'
import { inspectorChecks } from './Inspector.jsx'
import Wave from './Wave.jsx'
import './Overview.css'

const keyOf = (o) => o?.metadata?.uid || o?.metadata?.name
const podName = (o) => o?.metadata?.name
const logCheck = (p) =>
  need('get', 'pods', p.metadata.namespace, podName(p), 'log')
const shortName = (o, owner) => {
  const name = podName(o)
  return name.startsWith(owner + '-') ? name.slice(owner.length + 1) : name
}
const states = (p) => [
  ...(p?.status?.initContainerStatuses || []),
  ...(p?.status?.containerStatuses || []),
]
const restartCount = (p) => {
  const data = states(p)
  return data.length
    ? data.reduce((n, c) => n + (c.restartCount || 0), 0)
    : null
}

function health(pod) {
  const s = pod.status || {}
  if (pod.metadata.deletionTimestamp) return ['mut', 'Terminating']
  if (s.phase === 'Succeeded') return ['green', 'Complete']
  const failed = states(pod).find(
    (c) =>
      c.state?.waiting?.reason &&
      !['ContainerCreating', 'PodInitializing'].includes(
        c.state.waiting.reason,
      ),
  )
  const terminated = states(pod).find((c) => c.state?.terminated?.exitCode > 0)
  if (failed || terminated || s.phase === 'Failed')
    return [
      'red',
      failed?.state.waiting.reason ||
        terminated?.state.terminated.reason ||
        s.reason ||
        'Failed',
    ]
  if (s.conditions?.some((c) => c.type === 'Ready' && c.status === 'True'))
    return ['green', 'Ready']
  if (
    !s.conditions?.some((c) => c.type === 'Ready') &&
    s.containerStatuses?.length &&
    s.containerStatuses.every((c) => c.ready)
  )
    return ['green', 'Ready']
  return [
    'gold',
    s.conditions?.find((c) => c.type === 'PodScheduled' && c.status === 'False')
      ?.reason || (s.phase === 'Running' ? 'Not ready' : s.phase || 'Unknown'),
  ]
}

function message(pod) {
  const failed = states(pod).find(
    (c) => !c.ready && (c.state?.waiting || c.state?.terminated),
  )
  const last = failed?.state?.terminated || failed?.lastState?.terminated
  if (last?.reason && last.exitCode !== 0)
    return [
      failed.name,
      last.reason,
      last.exitCode != null && 'exit ' + last.exitCode,
    ]
      .filter(Boolean)
      .join(' · ')
  return (
    failed?.state?.waiting?.message ||
    pod.status?.conditions?.find(
      (c) => c.type === 'PodScheduled' && c.status === 'False',
    )?.message ||
    pod.status?.message ||
    pod.spec?.nodeName ||
    'Select a pod to inspect it'
  )
}

// Kubernetes resource quantities use decimal, binary and exponential suffixes.
function quantity(text) {
  const match =
    /^([+]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?\d+)?)([a-zA-Z]*)$/.exec(
      String(text),
    )
  if (!match) return null
  const scale = {
    '': 1,
    n: 1e-9,
    u: 1e-6,
    m: 1e-3,
    k: 1e3,
    K: 1e3,
    M: 1e6,
    G: 1e9,
    T: 1e12,
    P: 1e15,
    E: 1e18,
    Ki: 2 ** 10,
    Mi: 2 ** 20,
    Gi: 2 ** 30,
    Ti: 2 ** 40,
    Pi: 2 ** 50,
    Ei: 2 ** 60,
  }
  const value = Number(match[1]) * scale[match[2]]
  return Number.isFinite(value) ? value : null
}

function sum(containers, pick) {
  const values = containers?.map((c) => quantity(pick(c)))
  if (!values?.length || values.includes(null)) return null
  return values.reduce((a, b) => a + b, 0)
}

function display(n, scale) {
  if (n == null) return '—'
  const v = n * scale
  return v > 0 && v < 0.1
    ? '<0.1'
    : v.toLocaleString(undefined, { maximumFractionDigits: v < 10 ? 1 : 0 })
}

// Collect while visible. A bounded history survives a trip to another tab.
const observed = new Map()
// Never splice a recreated pod's history into its predecessor's graph.
function useSamples(call, pod, interval, op) {
  const visible = useViewVisible()
  const request = useRef(call)
  request.current = call
  const current = useRef(pod)
  current.current = pod
  const uid = keyOf(pod)
  const blocked = usePermission(
    pod &&
      (op === 'metrics'
        ? need(
            'get',
            'pods.metrics.k8s.io',
            pod.metadata.namespace,
            podName(pod),
          )
        : logCheck(pod)),
  )
  const [state, setState] = useState({})
  useEffect(() => {
    if (!uid || blocked || !visible) return
    let cancelled = false,
      timer
    async function poll() {
      if (cancelled) return
      const p = current.current
      const name = podName(p),
        namespace = p.metadata.namespace
      try {
        if (op === 'metrics') {
          const result = await request.current({ op, namespace, podName: name })
          if (cancelled) return
          const data = result.find(
            (item) =>
              podName(item) === name &&
              (!item.metadata.namespace ||
                item.metadata.namespace === namespace),
          )
          if (
            !data ||
            Date.parse(data.timestamp) <
              Date.parse(p.metadata.creationTimestamp)
          )
            throw Error('Waiting for the Metrics API to sample this pod.')
          const sample = {
            t: Date.parse(data.timestamp) || Date.now(),
            cpu: sum(data.containers, (c) => c.usage?.cpu),
            memory: sum(data.containers, (c) => c.usage?.memory),
            restarts: restartCount(p),
          }
          const prior = observed.get(uid) || []
          const last = prior.at(-1)
          const series =
            last && last.t > sample.t
              ? prior
              : [
                  ...prior
                    .filter(
                      (s) => s.t !== sample.t && sample.t - s.t <= 21600000,
                    )
                    .slice(-1439),
                  sample,
                ]
          observed.delete(uid)
          observed.set(uid, series)
          if (observed.size > 32) observed.delete(observed.keys().next().value)
          setState({ uid, series })
        } else {
          const container = p.spec?.containers?.[0]?.name
          const raw = await request.current({
            op,
            namespace,
            kind: 'pods',
            name,
            container,
            tail: 4,
            timestamps: true,
          })
          if (!cancelled)
            setState({
              uid,
              lines: raw.trimEnd().split('\n').filter(Boolean).slice(-4),
            })
        }
      } catch (error) {
        if (!cancelled) setState({ uid, error: String(error.message || error) })
      }
      if (!cancelled) timer = setTimeout(poll, interval)
    }
    poll()
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [uid, interval, op, blocked, visible])
  if (blocked) return blocked === checking ? {} : { blocked, error: blocked }
  return state.uid === uid ? state : {}
}

function Spark({ series, field, color, readAt }) {
  const id = useId()
  const data = series.filter((s) => s[field] != null)
  if (data.length < 2) return null
  const min = data[0].t,
    max = data.at(-1).t
  const top = Math.max(...data.map((s) => s[field])) || 1
  const groups = []
  for (const point of data) {
    if (!groups.length || point.t - groups.at(-1).at(-1).t > 45000)
      groups.push([])
    groups.at(-1).push(point)
  }
  const position = (t) => ((t - min) * 240) / (max - min || 1)
  const pathFor = (data) =>
    data
      .map(
        (s, i) =>
          (i ? 'L' : 'M') +
          ((s.t - min) * 240) / (max - min || 1) +
          ',' +
          (35 - (s[field] / top) * 30),
      )
      .join(' ')
  const selected = data.find((s) => s.t === readAt)
  const x = selected && ((selected.t - min) * 240) / (max - min || 1)
  return (
    <svg
      className="ov-spark"
      viewBox="0 0 240 38"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor={color} stopOpacity=".32" />
          <stop offset="1" stopColor={color} stopOpacity=".02" />
        </linearGradient>
      </defs>
      {groups.map((group) =>
        group.length === 1 ? (
          <circle
            key={group[0].t}
            cx={position(group[0].t)}
            cy={35 - (group[0][field] / top) * 30}
            r={2}
            fill={color}
          />
        ) : (
          <g key={group[0].t}>
            <path
              d={
                pathFor(group) +
                ' L' +
                position(group.at(-1).t) +
                ' 38 H' +
                position(group[0].t) +
                'Z'
              }
              fill={'url(#' + id + ')'}
            />
            <path
              d={pathFor(group)}
              fill="none"
              stroke={color}
              strokeWidth="1.6"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        ),
      )}
      {selected && (
        <path
          d={'M' + x + ' 0 V38'}
          stroke={color}
          strokeDasharray="2 2"
          vectorEffect="non-scaling-stroke"
        />
      )}
    </svg>
  )
}

function Metrics({ pod, call, notify, publish }) {
  const {
    series: history = [],
    error,
    blocked,
  } = useSamples(call, pod, 15000, 'metrics')
  const [minutes, range] = useState(15)
  useEffect(() => {
    publish?.({
      tab: 'Overview',
      namespace: pod.metadata.namespace,
      pod: podName(pod),
      podUid: pod.metadata.uid,
      container: pod.spec?.containers?.[0]?.name,
      minutes,
    })
    return () => publish?.(undefined)
  }, [pod, minutes, publish])
  const series = history.filter(
    (point) => history.at(-1).t - point.t <= minutes * 60000,
  )
  const [readAt, read] = useState(null)
  const current = series.find((s) => s.t === readAt) || series.at(-1)
  const hover = current?.t === readAt
  const metrics = [
    ['cpu', 'CPU', 'mCPU', 1000, 'blue', Cpu],
    ['memory', 'Memory', 'MiB', 1 / 1048576, 'purple', HardDrive],
    ['restarts', 'Restarts', 'total', 1, 'gold', RotateCcw],
  ]
  return (
    <section>
      <div className="ov-title">
        <h3>Pod metrics</h3>
        {error ? (
          <Permit reason={blocked}>
            <button className="ov-link" onClick={() => notify(error, true)}>
              Metrics unavailable <CircleAlert size={14} />
            </button>
          </Permit>
        ) : (
          <span title={current && new Date(current.t).toLocaleString()}>
            {current
              ? (hover
                  ? 'At'
                  : series.length +
                    (series.length === 1 ? ' sample' : ' samples')) +
                ' · ' +
                new Date(current.t).toLocaleTimeString()
              : 'Sampling…'}
          </span>
        )}
        <select
          value={minutes}
          aria-label="Metric window"
          title="Samples collected while viewing this pod"
          onChange={(e) => {
            range(Number(e.target.value))
            read(null)
          }}
        >
          <option value="15">15 min</option>
          <option value="60">1 hour</option>
          <option value="360">6 hours</option>
        </select>
      </div>
      <div className="ov-metrics">
        {metrics.map(([field, label, unit, scale, hue, Icon]) => {
          const value =
            field === 'restarts' && !hover
              ? restartCount(pod)
              : current?.[field]
          const limit =
            field === 'restarts'
              ? null
              : (quantity(pod.spec?.resources?.limits?.[field]) ??
                sum(pod.spec?.containers, (c) => c.resources?.limits?.[field]))
          const ratio = limit && value != null ? value / limit : null
          const shade = ratio >= 0.95 ? 'red' : hue
          const color = 'var(--' + shade + ')'
          const historical = series.filter((s) => s[field] != null)
          const high = Math.max(...historical.map((s) => s[field]))
          return (
            <div
              className="ov-card ov-metric"
              key={field}
              title={
                historical.length > 1
                  ? 'Observed peak ' +
                    display(high, scale) +
                    ' ' +
                    unit +
                    ' since ' +
                    new Date(historical[0].t).toLocaleTimeString()
                  : undefined
              }
            >
              <div className="ov-number">
                <div>
                  <Icon size={14} color={color} /> {label}
                </div>
                <strong>{display(value, scale)}</strong>{' '}
                {value != null && <span>{unit}</span>}
              </div>
              <div className="ov-graph" onPointerLeave={() => read(null)}>
                {historical.length > 1 ? (
                  <>
                    <Spark
                      series={series}
                      field={field}
                      color={color}
                      readAt={readAt}
                    />
                    <input
                      type="range"
                      className="ov-scrub"
                      min={0}
                      max={historical.length - 1}
                      aria-label={label + ' history'}
                      value={
                        hover
                          ? Math.max(
                              0,
                              historical.findIndex((s) => s.t === readAt),
                            )
                          : historical.length - 1
                      }
                      aria-valuetext={
                        display(value, scale) +
                        ' ' +
                        unit +
                        ' at ' +
                        new Date(current.t).toLocaleTimeString()
                      }
                      onChange={(e) =>
                        read(historical[Number(e.target.value)].t)
                      }
                      onBlur={() => read(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') read(null)
                      }}
                      onPointerMove={(e) => {
                        if (e.pointerType !== 'mouse') return
                        const { left, width } =
                          e.currentTarget.getBoundingClientRect()
                        const t =
                          historical[0].t +
                          ((historical.at(-1).t - historical[0].t) *
                            (e.clientX - left)) /
                            width
                        read(
                          historical.reduce((n, s) =>
                            Math.abs(s.t - t) < Math.abs(n.t - t) ? s : n,
                          ).t,
                        )
                      }}
                    />
                  </>
                ) : ratio != null ? (
                  <div className="ov-track">
                    <div
                      style={{
                        width: Math.min(100, ratio * 100) + '%',
                        background: color,
                      }}
                    />
                  </div>
                ) : null}
                <div className="ov-caption">
                  {limit
                    ? 'Limit ' + display(limit, scale) + ' ' + unit
                    : field === 'restarts'
                      ? 'Pod lifetime'
                      : error
                        ? 'No sample'
                        : 'No total limit'}
                </div>
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function LogLine({ line }) {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[^ ]*)\s+(.*)$/.exec(line)
  let text = match ? match[2] : line
  let level
  if (text.startsWith('{')) {
    try {
      const row = JSON.parse(text)
      level = row.level || row.severity
      if (typeof (row.message ?? row.msg) === 'string')
        text = row.message ?? row.msg
    } catch {
      /* A fragment of an ongoing JSON message can still be read as text. */
    }
  }
  const m = /^\[?(INFO|WARN(?:ING)?|DEBUG|ERROR|TRACE|FATAL)\b\]?[ :]+/i.exec(
    text,
  )
  if (!level && m) {
    level = m[1]
    text = text.slice(m[0].length)
  }
  const shade = /error|fatal/i.test(level)
    ? 'red'
    : /warn/i.test(level)
      ? 'gold'
      : 'blue'
  return (
    <div className="ov-line" title={line}>
      {match && <time>{match[1].slice(11, 19)}</time>}
      {level && (
        <b style={{ color: 'var(--' + shade + ')' }}>
          {String(level).toUpperCase()}
        </b>
      )}
      <span>{text}</span>
    </div>
  )
}

function RecentLogs({ pod, call, openLogs, notify }) {
  const { lines, error, blocked } = useSamples(call, pod, 10000, 'logs')
  return (
    <section className="ov-card">
      <div className="ov-title">
        <h3>Recent logs</h3>
        <span>{pod.spec?.containers?.[0]?.name} · UTC</span>
        <Permit checks={logCheck(pod)}>
          <button className="ov-link" onClick={openLogs}>
            Open logs <ArrowUpRight size={15} />
          </button>
        </Permit>
      </div>
      <div className="ov-logbox">
        {lines?.length ? (
          lines.map((line, i) => <LogLine line={line} key={i} />)
        ) : error ? (
          <Permit reason={blocked}>
            <button className="ov-link" onClick={() => notify(error, true)}>
              Logs unavailable <CircleAlert size={14} />
            </button>
          </Permit>
        ) : (
          <span>{lines ? 'No lines returned' : 'Reading logs…'}</span>
        )}
      </div>
    </section>
  )
}

function Facts({ obj, go, scope }) {
  const meta = obj.metadata
  const { kind } = obj
  const facts = [
    ['API version', obj.apiVersion],
    ['Namespace', meta.namespace],
    [
      'Created',
      meta.creationTimestamp &&
        new Date(meta.creationTimestamp).toLocaleString(),
    ],
    [
      'Owner',
      meta.ownerReferences?.map((o) => o.kind + '/' + o.name).join(', '),
    ],
    ['Resource version', meta.resourceVersion],
    ['Generation', meta.generation],
    ['Phase', obj.status?.phase],
    ['Type', obj.type],
    ['Storage class', obj.spec?.storageClassName],
    ['Capacity', obj.status?.capacity?.storage],
    ['Cluster IP', obj.spec?.clusterIP],
    [
      'Ports',
      kind === 'Service' &&
        obj.spec?.ports?.map((p) => p.port + '/' + p.protocol).join(', '),
    ],
    ['Node', obj.spec?.nodeName],
    ['Version', obj.status?.nodeInfo?.kubeletVersion],
    [
      'Data keys',
      ['Secret', 'ConfigMap'].includes(kind) &&
        Object.keys(obj.data || {}).join(', '),
    ],
    ['UID', meta.uid],
  ].filter(([, v]) => typeof v === 'number' || (typeof v === 'string' && v))
  const conditions = Array.isArray(obj.status?.conditions)
    ? obj.status.conditions
    : []
  return (
    <>
      <section className="ov-card">
        <div className="ov-title">
          <h3>Resource details</h3>
          <Permit checks={inspectorChecks('Describe', scope, obj)}>
            <button className="ov-link" onClick={() => go('Describe')}>
              Describe <ArrowUpRight size={15} />
            </button>
          </Permit>
        </div>
        <dl className="ov-facts">
          {facts.map(([key, value]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
      </section>
      {conditions.length > 0 && (
        <section className="ov-card">
          <div className="ov-title">
            <h3>Conditions</h3>
          </div>
          <dl className="ov-facts">
            {conditions.map((c, i) => (
              <div key={i}>
                <dt>{String(c?.type ?? '')}</dt>
                <dd>
                  {[c?.status, c?.reason, c?.message]
                    .filter(Boolean)
                    .map(String)
                    .join(' · ')}
                </dd>
              </div>
            ))}
          </dl>
        </section>
      )}
      {Object.keys(meta.labels || {}).length > 0 && (
        <section className="ov-card">
          <div className="ov-title">
            <h3>Labels</h3>
          </div>
          <dl className="ov-facts">
            {Object.entries(meta.labels).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{String(v)}</dd>
              </div>
            ))}
          </dl>
        </section>
      )}
    </>
  )
}

function sliceAt(items, index, size) {
  const pages = Math.max(1, Math.ceil(items.length / size))
  const start = Math.min(index, pages - 1) * size
  return [items.slice(start, start + size), pages, start / size]
}

function ServiceDialog({ service, call, close, openResource, current }) {
  const dialog = useRef(null)
  const [result, setResult] = useState({})
  const { name, namespace } = service.metadata
  const spec = service.spec || {}
  const denied = usePermission(
    need('list', 'endpointslices.discovery.k8s.io', namespace),
  )
  useLayoutEffect(() => {
    const d = dialog.current
    d.showModal()
    return () => d.close()
  }, [])
  useEffect(() => {
    if (denied) return
    let active = true
    call({
      op: 'list',
      namespace,
      kind: 'endpointslices.discovery.k8s.io',
      selector: 'kubernetes.io/service-name=' + name,
    })
      .then((slices) => {
        if (!active) return
        const endpoints = slices.flatMap((slice) =>
          (slice.endpoints || []).map((e) => ({
            ...e,
            ports: (slice.ports || [])
              .map((p) => (p.port ?? 'Any') + '/' + (p.protocol || 'TCP'))
              .join(', '),
          })),
        )
        setResult({ endpoints })
      })
      .catch((e) => {
        if (active) setResult({ error: e.message || String(e) })
      })
    return () => {
      active = false
    }
  }, [name, namespace, call, denied])
  const { endpoints, error } = denied
    ? { error: denied === checking ? '' : denied }
    : result
  function visit(o) {
    close()
    openResource(o)
  }
  return (
    <dialog
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault()
        close()
      }}
      className="sheet ov-service"
      aria-label={'Service ' + name}
    >
      <div className="row sheetHead">
        <Network size={18} />
        <h2 className="grow">{name}</h2>
        <button
          className="bare"
          aria-label="Close service details"
          onClick={close}
        >
          <X size={17} />
        </button>
      </div>
      <div className="sheetBody stack">
        <div className="row">
          <span className="grow">
            {namespace} · {spec.type || 'ClusterIP'} ·{' '}
            {spec.externalName || spec.clusterIP || 'No cluster IP'}
          </span>
          {!current && (
            <Permit checks={need('list', 'services', namespace)}>
              <button
                className="ov-link"
                onClick={() => visit({ ...service, kind: 'Service' })}
              >
                Open service <ArrowUpRight size={15} />
              </button>
            </Permit>
          )}
        </div>
        <div>
          <h3>Service ports</h3>
          {(spec.ports || []).map((p, i) => (
            <div className="row ov-route" key={i}>
              <span className="grow">
                {p.name && p.name + ' · '}
                {p.port}/{p.protocol || 'TCP'}
              </span>
              <span>Target {p.targetPort ?? p.port}</span>
              {p.nodePort && <span>Node {p.nodePort}</span>}
            </div>
          ))}
          {!spec.ports?.length && <p>No ports specified</p>}
        </div>
        <div>
          <h3>Endpoints {endpoints && '· ' + endpoints.length}</h3>
          <div className="ov-endpoints" aria-live="polite">
            {error ? (
              <p className="red">{error}</p>
            ) : !endpoints ? (
              <Wave compact label="Reading EndpointSlices" />
            ) : !endpoints.length ? (
              <p>No endpoints published</p>
            ) : (
              endpoints.map((e, i) => {
                const target = e.targetRef
                const pod =
                  target?.kind === 'Pod' &&
                  target.name &&
                  (!target.namespace || target.namespace === namespace)
                const ready = e.conditions?.ready
                const address = e.addresses.join(', ')
                return (
                  <div className="row ov-route" key={i}>
                    <div className="grow">
                      {pod ? (
                        <Permit checks={need('list', 'pods', namespace)}>
                          <button
                            className="ov-link"
                            onClick={() =>
                              visit({
                                kind: 'Pod',
                                metadata: {
                                  name: target.name,
                                  namespace,
                                  uid: target.uid,
                                },
                              })
                            }
                          >
                            {target.name} <ArrowUpRight size={13} />
                          </button>
                        </Permit>
                      ) : (
                        <strong>{target?.name || e.hostname || address}</strong>
                      )}
                      <small>
                        {(target?.name || e.hostname) && address + ' · '}
                        {e.ports}
                      </small>
                    </div>
                    <span
                      className={
                        ready == null ? 'muted' : ready ? 'green' : 'gold'
                      }
                    >
                      {ready == null
                        ? 'Unknown'
                        : ready
                          ? 'Ready'
                          : 'Not ready'}
                      {e.conditions?.terminating ? ' · Terminating' : ''}
                    </span>
                  </div>
                )
              })
            )}
          </div>
        </div>
      </div>
    </dialog>
  )
}

export default function Overview({
  obj,
  scope,
  pods = [],
  services = [],
  call,
  notify,
  go,
  openResource,
  ask,
  publish,
  podView,
  onPodView,
}) {
  const [view, setView] = useState({
    selection: '',
    page: 0,
    svcIndex: 0,
    ...podView,
  })
  const { selection, page, svcIndex } = view
  const [details, setDetails] = useState(null)
  function change(patch) {
    const next = { ...view, ...patch }
    setView(next)
    onPodView?.(next)
  }
  if (!obj?.metadata) return null
  const group = obj.kind === 'Pod' ? [obj] : pods
  const dialog = details && (
    <ServiceDialog
      service={details}
      call={call}
      close={() => setDetails(null)}
      openResource={openResource}
      current={obj.kind === 'Service'}
    />
  )
  if (!group.length)
    return (
      <div className="ov">
        {obj.kind === 'Service' && (
          <button onClick={() => setDetails(obj)}>
            <Network size={15} />
            Service ports and endpoints
          </button>
        )}
        <Facts obj={obj} go={go} scope={scope} />
        {dialog}
      </div>
    )
  const owner = obj.metadata.name
  const service =
    obj.kind !== 'Service' &&
    services.length > 0 &&
    services[svcIndex % services.length]
  const [shown, pages, index] = sliceAt(group, page, 4)
  const active =
    shown.find((p) => keyOf(p) === selection) ||
    shown.find((p) => health(p)[0] === 'red') ||
    shown.find((p) => health(p)[0] === 'gold') ||
    shown[0]
  const [tone, reason] = health(active)
  const activeName =
    (obj.kind === 'Node' ? active.metadata.namespace + '/' : '') +
    podName(active)
  const openLogs = () => go('Logs', activeName)
  const info = message(active)
  const restarts = restartCount(active)
  const Health = {
    green: CheckCircle2,
    red: CircleAlert,
    gold: Clock3,
    mut: CircleDashed,
  }[tone]
  const Icon =
    obj.kind === 'Service' ? Network : obj.kind === 'Pod' ? Box : Boxes
  const center = (
    <Permit
      checks={obj.kind !== 'Service' && inspectorChecks('YAML', scope, obj)}
    >
      <button
        className="ov-node ov-controller"
        onClick={() => (obj.kind === 'Service' ? setDetails(obj) : go('YAML'))}
        title={
          obj.kind === 'Service'
            ? 'View service endpoints'
            : 'Inspect ' + owner + ' YAML'
        }
      >
        <Icon size={19} />
        <span>
          <small>{obj.kind}</small>
          <strong>{owner}</strong>
        </span>
      </button>
    </Permit>
  )
  return (
    <div className="ov">
      <section className="ov-card">
        <div className="ov-title">
          <h3>Workload map</h3>
          {pages > 1 && (
            <div className="ov-switch">
              <button
                aria-label="Previous pods"
                disabled={!index}
                onClick={() => change({ page: index - 1 })}
              >
                <ChevronLeft size={15} />
              </button>
              {index * 4 + 1}–{index * 4 + shown.length} of {group.length}
              <button
                aria-label="Next pods"
                disabled={index === pages - 1}
                onClick={() => change({ page: index + 1 })}
              >
                <ChevronRight size={15} />
              </button>
            </div>
          )}
          {obj.kind === 'Deployment' && (
            <Permit checks={inspectorChecks('Revisions', scope, obj)}>
              <button className="ov-link" onClick={() => go('Revisions')}>
                <GitCompare size={15} /> Compare revisions
              </button>
            </Permit>
          )}
        </div>
        <div className={'ov-map' + (pages > 1 ? ' ov-paged' : '')}>
          {service && (
            <>
              <div className="ov-services">
                <button
                  className="ov-node"
                  onClick={() => setDetails(service)}
                  title={'View service ' + podName(service)}
                >
                  <Network size={19} />
                  <span>
                    <small>
                      Service{' '}
                      {service.spec?.ports?.[0]?.port &&
                        '· :' + service.spec.ports[0].port}
                    </small>
                    <strong>{podName(service)}</strong>
                  </span>
                </button>
                {services.length > 1 && (
                  <button
                    className="ov-link"
                    onClick={() =>
                      change({ svcIndex: (svcIndex + 1) % services.length })
                    }
                  >
                    Next service · {(svcIndex % services.length) + 1}/
                    {services.length} <ChevronRight size={14} />
                  </button>
                )}
              </div>
              <i className="ov-edge ov-service-edge" />
            </>
          )}
          {obj.kind !== 'Pod' && (
            <>
              {center}
              <i className="ov-edge" />
            </>
          )}
          <div className="ov-pods">
            {shown.map((p) => {
              const [t, state] = health(p)
              return (
                <button
                  key={keyOf(p)}
                  aria-pressed={keyOf(p) === keyOf(active)}
                  title={podName(p) + ' · ' + state}
                  className="ov-node ov-pod"
                  onClick={() => change({ selection: keyOf(p) })}
                >
                  <Box size={15} style={{ color: 'var(--' + t + ')' }} />
                  <span>
                    {obj.kind === 'Node'
                      ? p.metadata.namespace + '/' + podName(p)
                      : shortName(p, owner)}
                  </span>
                  <small style={{ color: 'var(--' + t + ')' }}>{state}</small>
                </button>
              )
            })}
          </div>
        </div>
        <div className="ov-detail">
          <Health size={19} style={{ color: 'var(--' + tone + ')' }} />
          <div>
            {obj.kind === 'Pod' ? (
              <strong title={activeName}>{activeName}</strong>
            ) : (
              <Permit checks={need('list', 'pods', active.metadata.namespace)}>
                <button
                  className="ov-open-pod"
                  onClick={() => openResource({ ...active, kind: 'Pod' })}
                  title={'Open pod ' + activeName}
                >
                  {activeName} <ArrowUpRight size={12} />
                </button>
              </Permit>
            )}
            <span title={info}>
              {info}
              {restarts != null &&
                ' · ' + restarts + ' restart' + (restarts === 1 ? '' : 's')}
            </span>
          </div>
          <button
            className="ov-link"
            title="Ask about this pod"
            aria-label="Ask about this pod"
            onClick={() =>
              ask(
                'Investigate pod ' +
                  podName(active) +
                  ' in ' +
                  active.metadata.namespace +
                  '. Status ' +
                  reason +
                  '. ' +
                  info +
                  '\nRestart count ' +
                  (restarts ?? 'unknown') +
                  '.',
              )
            }
          >
            <Sparkles size={15} />
          </button>
          <Permit checks={logCheck(active)}>
            <button className="ov-link" onClick={openLogs}>
              <TerminalSquare size={15} /> Logs
            </button>
          </Permit>
        </div>
      </section>
      <Metrics
        publish={publish}
        key={keyOf(active)}
        pod={active}
        call={call}
        notify={notify}
      />
      <RecentLogs
        pod={active}
        call={call}
        openLogs={openLogs}
        notify={notify}
      />
      <Facts obj={obj} go={go} scope={scope} />
      {dialog}
    </div>
  )
}
