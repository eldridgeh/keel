import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUpRight,
  Box,
  Boxes,
  Camera,
  CheckCircle2,
  CircleAlert,
  Database,
  Expand,
  Globe,
  HardDrive,
  Layers,
  Network,
  RefreshCw,
  RotateCcw,
  Route,
  Shield,
  Sparkles,
  X,
} from 'lucide-react'
import Wave from './Wave.jsx'
import {
  Permit,
  need,
  anyOf,
  usePermission,
  usePermissions,
  checking,
} from './Permissions.jsx'
import './Topology.css'

const key = (x) => (x.namespace ? x.namespace + '/' + x.name : x.name)
const plural = {
  Pod: 'pods',
  Service: 'services',
  Gateway: 'gateways.gateway.networking.k8s.io',
  EndpointSlice: 'endpointslices.discovery.k8s.io',
  NetworkPolicy: 'networkpolicies.networking.k8s.io',
  Claim: 'persistentvolumeclaims',
  Volume: 'persistentvolumes',
  StorageClass: 'storageclasses.storage.k8s.io',
  Snapshot: 'volumesnapshots.snapshot.storage.k8s.io',
}
const icons = {
  Pod: Box,
  Service: Network,
  Gateway: Globe,
  EndpointSlice: Boxes,
  NetworkPolicy: Shield,
  Claim: Database,
  Volume: HardDrive,
  StorageClass: Layers,
  Snapshot: Camera,
}
const netTabs = {
  services: 'Services',
  policies: 'Policies',
  gateways: 'Gateways',
  unresolved: 'Unresolved',
}
const diskTabs = {
  claims: 'Claims',
  volumes: 'Volumes',
  classes: 'Classes',
  snapshots: 'Snapshots',
}
const join = (values) =>
  values.filter((x) => x !== undefined && x !== null && x !== '').join(' · ')
const count = (n, noun, plural = noun + 's') =>
  n + ' ' + (n === 1 ? noun : plural)
const names = (values) => values.filter(Boolean).join(', ')
// The host restores the same modal object after a resource visit or handoff.
// Keep navigation state for that visit only. Never cache cluster responses.
const visits = new WeakMap()
function Node({ type, item, open, description, color = 'blue', children }) {
  const Icon = icons[type] || Route
  const kind = item.resource || plural[type]
  return (
    <div className="tp-node">
      <Permit checks={need('list', kind, item.namespace)}>
        <button
          className="tp-link"
          title={'Open ' + type + ' ' + key(item)}
          onClick={() => open(kind, item.name, item.namespace)}
        >
          <Icon className={color} size={19} />
          <span>
            <small>{type}</small>
            <strong>{key(item)}</strong>
            {description && <small>{description}</small>}
          </span>
          <ArrowUpRight size={15} />
        </button>
      </Permit>
      {children}
    </div>
  )
}
function Edge({ text }) {
  return (
    <div className="tp-edge">
      <ArrowDown size={15} />
      {text}
    </div>
  )
}
function Flow({ children }) {
  return <div className="tp-flow">{children}</div>
}
function Marks({ rows }) {
  if (!rows?.length) return null
  return (
    <div className="tp-marks">
      {rows.map((c, i) => (
        <span
          key={i}
          title={c.message || c.reason}
          className={c.status === 'False' ? 'gold' : ''}
        >
          {c.type} {c.status}
          {c.reason && c.reason !== c.type ? ' · ' + c.reason : ''}
        </span>
      ))}
    </div>
  )
}
function Path({ path, open }) {
  const r = path
  return (
    <div className="tp-path">
      {r.parents?.map((p, i) => (
        <React.Fragment key={i}>
          {p.gateway ? (
            <Node
              type="Gateway"
              item={p.gateway}
              open={open}
              description={join([
                p.section,
                p.port,
                names(p.gateway.addresses),
              ])}
            />
          ) : (
            <small>
              {p.kind} · {key(p)} · reference only
            </small>
          )}
          <Marks rows={p.conditions} />
        </React.Fragment>
      ))}
      <Node
        type={r.kind}
        item={r}
        open={open}
        description={join([
          names(r.hosts) || 'Any host',
          names(
            r.matches.map((m) =>
              join([
                m.path?.type,
                m.path?.value,
                typeof m.method === 'string' ? m.method : m.method?.method,
              ]),
            ),
          ),
        ])}
      >
        <small>
          {join([
            r.ingressClass,
            r.port && 'Port ' + r.port,
            r.weight != null ? 'Weight ' + r.weight : null,
            names(r.addresses || []),
          ])}
        </small>
      </Node>
    </div>
  )
}
function selector(s) {
  if (!s) return ''
  const rows = Object.entries(s.matchLabels || {}).map(([k, v]) => k + '=' + v)
  for (const { key, operator, values } of s.matchExpressions || [])
    rows.push([key, operator, values?.join(',')].filter(Boolean).join(' '))
  return rows.join(', ') || 'all'
}
function Rule({ rule }) {
  const peers = rule.from || rule.to || []
  return (
    <div className="tp-rule">
      <div>
        {peers.length
          ? peers.map((p, i) => (
              <p key={i}>
                {p.ipBlock
                  ? join([
                      p.ipBlock.cidr,
                      p.ipBlock.except?.length
                        ? 'except ' + names(p.ipBlock.except)
                        : '',
                    ])
                  : join([
                      p.namespaceSelector
                        ? 'Namespaces ' + selector(p.namespaceSelector)
                        : 'This namespace',
                      p.podSelector ? 'Pods ' + selector(p.podSelector) : '',
                    ])}
              </p>
            ))
          : 'All peers'}
      </div>
      <small>
        {names(
          (rule.ports || []).map(
            (p) =>
              (p.port ?? 'All') +
              (p.endPort ? '–' + p.endPort : '') +
              '/' +
              (p.protocol || 'TCP'),
          ),
        ) || 'All ports'}
      </small>
    </div>
  )
}
function Policy({ item: p, open }) {
  return (
    <>
      <Node
        type="NetworkPolicy"
        item={p}
        open={open}
        description={'Pod selector · ' + selector(p.selector)}
      />
      {p.types.map((type) => (
        <section key={type}>
          <h3>{type} rules</h3>
          {p[type.toLowerCase()].length ? (
            p[type.toLowerCase()].map((r, i) => <Rule key={i} rule={r} />)
          ) : (
            <small>This policy allows no {type.toLowerCase()} traffic.</small>
          )}
        </section>
      ))}
      <h3>Selected pods · {p.pods.length}</h3>
      <div className="tp-wrap">
        {p.pods.map((name) => (
          <Permit key={name} checks={need('list', 'pods', p.namespace)}>
            <button onClick={() => open('pods', name, p.namespace)}>
              {name}
            </button>
          </Permit>
        ))}
      </div>
      <small>
        Allow rules from all policies selecting a pod are additive. Enforcement
        depends on the network plugin.
      </small>
    </>
  )
}
function NetworkView({ item: s, tab, data, open, choose }) {
  if (tab === 'policies') return <Policy item={s} open={open} />
  if (tab === 'unresolved')
    return (
      <>
        <Path path={s} open={open} />
        <Edge text="Service reference" />
        <strong>
          {s.namespaceRef}/{s.service}
        </strong>
        <small>
          The backend is outside this selection, missing or unreadable. Check
          the route’s resolved references.
        </small>
      </>
    )
  if (tab === 'gateways') {
    const paths = [
      ...data.services.flatMap((x) => x.paths),
      ...data.unresolved,
    ].filter((r) => r.parents?.some((p) => p.gateway?.uid === s.uid))
    return (
      <>
        <Node
          type="Gateway"
          item={s}
          open={open}
          description={names(s.addresses)}
        />
        <Marks rows={s.conditions} />
        <h3>Listeners</h3>
        {s.listeners.map((l) => (
          <div key={l.name} className="tp-rule">
            <b>{l.name}</b>
            <small>{join([l.hostname, l.protocol, l.port])}</small>
          </div>
        ))}
        <h3>Referenced by · {paths.length}</h3>
        {paths.map((p, i) => (
          <Permit key={i} checks={need('list', p.resource, p.namespace)}>
            <button
              className="tp-link"
              onClick={() => open(p.resource, p.name, p.namespace)}
            >
              {p.name} → {p.namespaceRef}/{p.service}
              <ArrowUpRight size={14} />
            </button>
          </Permit>
        ))}
      </>
    )
  }
  const endpoints = s.slices.flatMap((x) => x.endpoints)
  const ok = endpoints.filter((e) => e.conditions.ready === true).length
  const known = endpoints.filter((e) => e.conditions.ready != null).length
  const unmatched = s.pods.filter(
    (p) => !endpoints.some((e) => e.pod?.uid === p.uid),
  )
  return (
    <>
      <Flow>
        {s.paths.length ? (
          <>
            <div className="tp-grid">
              {s.paths.map((r, i) => (
                <Path key={i} path={r} open={open} />
              ))}
            </div>
            <Edge text="Declared service backend" />
          </>
        ) : (
          <small>No matching Ingress or Gateway route in this view</small>
        )}
        <Node
          type="Service"
          item={s}
          open={open}
          description={join([s.type, s.address, names(s.externalIPs)])}
        >
          <div className="tp-marks">
            {s.ports.map((p, i) => (
              <span key={i}>
                {join([
                  p.name,
                  p.port +
                    '/' +
                    (p.protocol || 'TCP') +
                    ' → ' +
                    (p.targetPort ?? p.port),
                ])}
              </span>
            ))}
          </div>
        </Node>
        {s.type !== 'ExternalName' && (
          <>
            <Edge
              text={join([
                s.slices.length + ' EndpointSlices',
                endpoints.length
                  ? ok + '/' + endpoints.length + ' ready'
                  : 'No visible endpoints',
                known < endpoints.length
                  ? endpoints.length - known + ' unknown'
                  : '',
              ])}
            />
            {s.slices.map((slice) => (
              <Node
                type="EndpointSlice"
                item={slice}
                key={key(slice)}
                open={open}
                description={join([
                  slice.family,
                  names(
                    slice.ports.map(
                      (p) => (p.port ?? 'Any') + '/' + (p.protocol || 'TCP'),
                    ),
                  ),
                ])}
              >
                {slice.endpoints.map((e, i) => {
                  const ready = e.conditions.ready
                  const Icon = ready ? CheckCircle2 : CircleAlert
                  const content = (
                    <>
                      <Icon size={15} className={ready ? 'green' : 'gold'} />
                      <span>
                        {e.pod?.name ||
                          (e.target &&
                            key({
                              namespace: e.targetNamespace,
                              name: e.target,
                            })) ||
                          names(e.addresses)}
                        <small>
                          {join([
                            e.target && names(e.addresses),
                            e.targetKind === 'Pod' &&
                              !e.pod &&
                              'Pod unavailable or replaced',
                            e.node,
                            e.zone,
                          ])}
                        </small>
                      </span>
                      <small>
                        {e.conditions.terminating
                          ? 'Terminating'
                          : ready == null
                            ? 'Unknown'
                            : ready
                              ? 'Ready'
                              : 'Not ready'}
                      </small>
                    </>
                  )
                  return e.pod ? (
                    <Permit
                      key={i}
                      checks={need('list', 'pods', e.pod.namespace)}
                    >
                      <button
                        className="tp-endpoint"
                        onClick={() =>
                          open('pods', e.pod.name, e.pod.namespace)
                        }
                      >
                        {content}
                      </button>
                    </Permit>
                  ) : (
                    <div className="tp-endpoint" key={i}>
                      {content}
                    </div>
                  )
                })}
              </Node>
            ))}
          </>
        )}
      </Flow>
      {unmatched.length > 0 && (
        <>
          <h3>Selected pods without a visible endpoint</h3>
          {unmatched.map((p) => (
            <Node
              key={key(p)}
              type="Pod"
              item={p}
              open={open}
              description={join([p.node, p.phase])}
            />
          ))}
        </>
      )}
      <h3>Policies selecting these pods · {s.policies.length}</h3>
      <div className="tp-wrap">
        {s.policies.map((name) => (
          <button
            key={name}
            onClick={() =>
              choose('policies', key({ namespace: s.namespace, name }))
            }
          >
            <Shield size={14} />
            {name}
          </button>
        ))}
      </div>
      <small>
        Paths follow object references in the selected scope. They do not
        measure live traffic.
      </small>
    </>
  )
}

// Honor both directions of the binding, including an older PV that still
// refers to a deleted PVC with the same name as its replacement.
function binding(pv, claim) {
  return (
    claim.volume === pv.name &&
    (!pv.claim ||
      (pv.claim === claim.name && pv.claimNamespace === claim.namespace)) &&
    (!pv.claimUID || pv.claimUID === claim.uid)
  )
}
// The source read protects against a replaced claim or snapshot. A POST
// creates the destination in that source namespace, without a resource name.
function volumeChecks(op, target) {
  if (!target) return null
  const { namespace, name } = target
  const restore = op === 'restore'
  return [
    need('get', restore ? plural.Snapshot : plural.Claim, namespace, name),
    op === 'expand'
      ? need('patch', plural.Claim, namespace, name)
      : need('create', restore ? plural.Claim : plural.Snapshot, namespace),
  ]
}
function StorageView({ item, tab, data, open, choose, act, locked }) {
  const claim =
    tab === 'claims'
      ? item
      : data.claims.find((c) =>
          tab === 'volumes'
            ? item.claim && binding(item, c)
            : tab === 'snapshots' &&
              item.claim === c.name &&
              item.namespace === c.namespace,
        )
  const pv =
    tab === 'volumes'
      ? item
      : claim && data.volumes.find((v) => binding(v, claim))
  const scName = claim?.storageClass ?? pv?.storageClass
  const sc =
    tab === 'classes' ? item : data.classes.find((c) => c.name === scName)
  const related = data.snapshots.filter(
    (s) => claim && s.namespace === claim.namespace && s.claim === claim.name,
  )
  const bound = claim?.phase === 'Bound'
  return (
    <>
      {tab === 'snapshots' && (
        <>
          <Node
            type="Snapshot"
            item={item}
            open={open}
            description={join([
              item.ready ? 'Ready' : 'Not ready',
              item.size,
              item.snapshotClass,
              item.created && new Date(item.created).toLocaleString(),
            ])}
          />
          {item.error && <small className="gold">{item.error}</small>}
          <Permit checks={volumeChecks('restore', item)}>
            <button
              disabled={locked || !item.ready}
              onClick={() => act('restore', item, claim)}
            >
              <RotateCcw size={15} />
              Restore to new claim
            </button>
          </Permit>
          <small>
            {item.claim
              ? 'Source claim name · ' + item.claim
              : 'Pre-provisioned snapshot'}
          </small>
        </>
      )}
      <Flow>
        {tab === 'volumes' && item.claim && !claim && (
          <small className="gold">
            {item.claimNamespace}/{item.claim} · Claim unavailable or binding
            changed
          </small>
        )}
        {tab === 'snapshots' && item.claim && (
          <small>
            {claim
              ? 'Current claim with this name. Snapshots record the source name only.'
              : 'Source claim unavailable.'}
          </small>
        )}
        {claim && (
          <>
            <Node
              type="Claim"
              item={claim}
              open={open}
              description={join([
                claim.phase,
                claim.volumeMode,
                names(claim.accessModes),
              ])}
            >
              <div className="tp-stats">
                <div>
                  <small>Requested</small>
                  <strong>{claim.requested || 'Unknown'}</strong>
                </div>
                <div>
                  <small>Allocated</small>
                  <strong>{claim.capacity || 'Pending'}</strong>
                </div>
              </div>
              <Marks rows={claim.conditions} />
            </Node>
            <Edge
              text={claim.volume ? 'Volume reference' : 'No volume assigned'}
            />
          </>
        )}
        {pv ? (
          <Node
            type="Volume"
            item={pv}
            open={open}
            description={join([
              pv.phase,
              pv.capacity,
              pv.driver,
              pv.reclaim && 'Reclaim · ' + pv.reclaim,
            ])}
          />
        ) : (
          claim?.volume && (
            <small>{claim.volume} · volume details unavailable</small>
          )
        )}
        {tab !== 'classes' && (pv || claim) && <Edge text="Storage class" />}
        {sc ? (
          <Node
            type="StorageClass"
            item={sc}
            open={open}
            description={join([
              sc.driver,
              sc.binding,
              sc.expansion ? 'Expansion enabled' : 'Expansion disabled',
              sc.default ? 'Default' : '',
            ])}
          />
        ) : scName ? (
          <small>{scName} · class details unavailable</small>
        ) : (
          (pv || claim) && <small>No class specified</small>
        )}
      </Flow>
      {tab === 'classes' && (
        <>
          <h3>Claims using this class</h3>
          <div className="tp-wrap">
            {data.claims
              .filter((c) => c.storageClass === sc.name)
              .map((c) => (
                <button key={key(c)} onClick={() => choose('claims', key(c))}>
                  {key(c)}
                </button>
              ))}
          </div>
        </>
      )}
      {claim && tab !== 'snapshots' && (
        <>
          <div className="tp-wrap">
            <Permit checks={volumeChecks('expand', claim)}>
              <button
                disabled={locked || !bound || sc?.expansion === false}
                onClick={() => act('expand', claim, claim)}
              >
                <Expand size={15} />
                Expand
              </button>
            </Permit>
            <Permit checks={volumeChecks('snapshot', claim)}>
              <button
                disabled={locked || !bound || !data.snapshotAPI}
                onClick={() => act('snapshot', claim, claim)}
              >
                <Camera size={15} />
                Take snapshot
              </button>
            </Permit>
          </div>
          <h3>Pod references · {claim.pods.length}</h3>
          {claim.pods.map((p, i) => (
            <Node
              key={i}
              type="Pod"
              item={p}
              open={open}
              description={join([
                p.volume,
                p.node,
                p.readOnly ? 'Read only' : '',
              ])}
            />
          ))}
          <h3>Snapshots · {related.length}</h3>
          {data.snapshotAPI ? (
            related.map((s) => (
              <button
                className="tp-link"
                key={key(s)}
                onClick={() => choose('snapshots', key(s))}
              >
                <Camera size={16} />
                {s.name}
                <small>{s.ready ? 'Ready' : 'Not ready'}</small>
              </button>
            ))
          ) : (
            <small>The VolumeSnapshot API was not discovered.</small>
          )}
        </>
      )}
    </>
  )
}

function Overlay({ draft, finish, scope, data, call }) {
  const ref = useRef()
  const [error, setError] = useState(''),
    [busy, setBusy] = useState(false)
  useLayoutEffect(() => {
    const d = ref.current
    d.showModal()
    return () => d.close()
  }, [])
  const { op, target, claim } = draft
  const checks = volumeChecks(op, target)
  const blocked = usePermission(checks)
  const title = {
    expand: 'Expand claim',
    snapshot: 'Take snapshot',
    restore: 'Restore to new claim',
    warnings: 'Unavailable data',
  }[op]
  const submit = async (e) => {
    e.preventDefault()
    if (busy || blocked) return
    const values = Object.fromEntries(new FormData(e.currentTarget))
    setBusy(true)
    setError('')
    try {
      const result = await call({
        op: 'topology.' + op,
        namespace: target.namespace,
        name: target.name,
        uid: target.uid,
        objectVersion: target.objectVersion,
        ...values,
      })
      finish(result, values)
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }
  return (
    <dialog
      ref={ref}
      className="tp-modal"
      aria-label={title}
      onCancel={(e) => {
        e.stopPropagation()
        e.preventDefault()
        if (!busy) finish()
      }}
    >
      <div className="tp-head">
        <h2>{title}</h2>
        <button
          className="bare icon"
          aria-label="Dismiss"
          disabled={busy}
          onClick={() => finish()}
        >
          <X size={16} />
        </button>
      </div>
      {op === 'warnings' ? (
        <section>
          {draft.warnings.map((w, i) => (
            <p key={i}>{w}</p>
          ))}
        </section>
      ) : (
        <form onSubmit={submit}>
          <fieldset disabled={busy}>
            <small>
              {scope.context} / {key(target)}
            </small>
            {op === 'expand' && (
              <p>
                Current request · {target.requested}. An expansion cannot be
                undone.
              </p>
            )}
            {op === 'snapshot' && (
              <>
                <label>
                  Snapshot name
                  <input
                    name="snapshotName"
                    required
                    defaultValue={
                      target.name + '-' + Math.floor(Date.now() / 1000)
                    }
                  />
                </label>
                <label>
                  Snapshot class
                  <select name="snapshotClass">
                    <option value="">Driver default</option>
                    {data.snapshotClasses.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name} · {c.driver}
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {op === 'restore' && (
              <>
                <label>
                  New claim name
                  <input
                    name="claimName"
                    required
                    defaultValue={(target.claim || target.name) + '-restored'}
                  />
                </label>
                <label>
                  Storage class
                  <select
                    name="storageClass"
                    defaultValue={claim?.storageClass || ''}
                  >
                    <option value="">Cluster default</option>
                    {data.classes.map((c) => (
                      <option key={c.name} value={c.name}>
                        {c.name} · {c.driver}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Volume mode
                  <select name="volumeMode" defaultValue={claim?.volumeMode}>
                    {['Filesystem', 'Block'].map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
                <label>
                  Access mode
                  <select
                    name="accessMode"
                    defaultValue={claim?.accessModes?.[0]}
                  >
                    {[
                      'ReadWriteOnce',
                      'ReadWriteMany',
                      'ReadOnlyMany',
                      'ReadWriteOncePod',
                    ].map((m) => (
                      <option key={m}>{m}</option>
                    ))}
                  </select>
                </label>
              </>
            )}
            {op !== 'snapshot' && (
              <label>
                Requested capacity
                <input
                  name="capacity"
                  required
                  placeholder="20Gi"
                  defaultValue={
                    op === 'restore' ? target.size || claim?.requested : ''
                  }
                />
              </label>
            )}
          </fieldset>
          <small role="alert" className="red">
            {error}
          </small>
          <div className="tp-head">
            <button type="button" disabled={busy} onClick={() => finish()}>
              Cancel
            </button>
            <Permit checks={checks}>
              <button disabled={busy} className="primary">
                {busy ? 'Submitting…' : title}
              </button>
            </Permit>
          </div>
        </form>
      )}
    </dialog>
  )
}

const tabFor = {
  Service: 'services',
  NetworkPolicy: 'policies',
  Gateway: 'gateways',
  GatewayClass: 'gateways',
  PersistentVolumeClaim: 'claims',
  PersistentVolume: 'volumes',
  StorageClass: 'classes',
  VolumeSnapshot: 'snapshots',
  VolumeSnapshotClass: 'snapshots',
  VolumeSnapshotContent: 'snapshots',
}
const resourceFor = {
  services: plural.Service,
  policies: plural.NetworkPolicy,
  gateways: plural.Gateway,
  claims: plural.Claim,
  volumes: plural.Volume,
  classes: plural.StorageClass,
  snapshots: plural.Snapshot,
}
// Each tab can provide useful results independently, even if supporting
// data such as pods, EndpointSlices, or snapshot classes is unavailable.
function tabChecks(mode, namespace, resources) {
  const known = new Set(resources?.map((r) => r.resource))
  const present = (kind) => !known.size || known.has(kind)
  const list = (kind) => need('list', kind, namespace)
  if (mode === 'storage')
    return {
      claims: list(plural.Claim),
      volumes: need('list', plural.Volume),
      classes: need('list', plural.StorageClass),
      snapshots: present(plural.Snapshot) && list(plural.Snapshot),
    }
  const routes = [
    'httproutes',
    'grpcroutes',
    'tlsroutes',
    'tcproutes',
    'udproutes',
  ]
    .map((type) => type + '.gateway.networking.k8s.io')
    .filter(present)
  return {
    services: list(plural.Service),
    policies: list(plural.NetworkPolicy),
    gateways: present(plural.Gateway) && list(plural.Gateway),
    unresolved: anyOf(list('ingresses.networking.k8s.io'), ...routes.map(list)),
  }
}
export function topologyRead(mode, namespace, resources) {
  return anyOf(...Object.values(tabChecks(mode, namespace, resources)))
}
const matches = (expected, actual) =>
  key(actual) === key(expected) &&
  (!expected.uid || expected.uid === actual.uid)

function connected(obj, pods) {
  if (!obj) return () => false
  const { kind, metadata: m } = obj
  const podMap = new Map(
    (kind === 'Pod' ? [obj] : pods)
      .filter((p) => p.metadata.namespace === m.namespace)
      .map((p) => [key(p.metadata), p.metadata]),
  )
  const relatedPod = (p) => {
    const ref = podMap.get(key(p))
    return !!ref && matches(ref, p)
  }
  const route = (path) => path.kind === kind && matches(m, path)
  return (tab, x) => {
    if (kind === 'GatewayClass')
      return tab === 'gateways' && x.gatewayClass === m.name
    if (kind === 'VolumeSnapshotClass')
      return tab === 'snapshots' && x.snapshotClass === m.name
    if (kind === 'VolumeSnapshotContent') {
      const ref = obj.spec?.volumeSnapshotRef
      return (
        tab === 'snapshots' &&
        ref &&
        matches(ref, x) &&
        (!x.content || x.content === m.name)
      )
    }
    if (tabFor[kind]) return tabFor[kind] === tab && matches(m, x)
    if (tab === 'unresolved') return route(x)
    if (tab === 'services') {
      if (kind === 'EndpointSlice') return x.slices.some((s) => matches(m, s))
      if (x.paths.some(route)) return true
    }
    if (tab === 'missing') return relatedPod(x)
    return ['services', 'claims'].includes(tab) && x.pods.some(relatedPod)
  }
}

// A route may have several unresolved backends and list order can change.
// Keep the backend identity separate from the object's UID.
function optionsFor(data, tab) {
  const occurrences = new Map()
  return (data?.[tab] || []).map((x) => {
    let id = key(x)
    if (tab === 'unresolved') {
      const route = JSON.stringify([
        id,
        x.resource,
        x.namespaceRef,
        x.service,
        x.port,
        x.hosts,
        x.matches,
      ])
      const n = occurrences.get(route) || 0
      occurrences.set(route, n + 1)
      id = route + '/' + n
    }
    return { x, id, uid: x.uid }
  })
}
export default function Topology({
  mode,
  modal,
  obj,
  scope,
  resources,
  pods = [],
  call,
  notify,
  refresh,
  openResource,
  ask,
  publish,
  namespace: browserNamespace,
}) {
  const network = mode === 'network'
  const tabs = network ? netTabs : diskTabs
  const visit = useRef(
    visits.get(modal) || {
      scroll: new Map(),
      origin: obj && {
        kind: obj.kind,
        name: obj.metadata.name,
        namespace: obj.metadata.namespace,
        uid: obj.metadata.uid,
      },
    },
  ).current
  const origin = visit.origin
  const activeOrigin =
    origin && obj?.kind === origin.kind && matches(origin, obj.metadata)
  const area = useRef(null)
  const [chosenTab, setTab] = useState(visit.tab)
  const [picks, setPicks] = useState(visit.picks || {}),
    [draft, setDraft] = useState(null),
    [state, setState] = useState({ loading: true }),
    [version, reload] = useState(0)
  const request = useRef(call)
  request.current = call
  const { context, config } = scope
  // A cluster-scoped object has no metadata.namespace. Respect the browser
  // filter unless a specific volume points directly at a named claim.
  const namespace = origin
    ? origin.namespace ||
      obj?.spec?.claimRef?.namespace ||
      obj?.spec?.volumeSnapshotRef?.namespace ||
      browserNamespace ||
      ''
    : scope.namespace
  const checks = tabChecks(mode, namespace, resources)
  const reasons = usePermissions(Object.values(checks))
  const names = Object.keys(checks)
  const first = names.find((k, i) => checks[k] && !reasons[i])
  const blocked = !first && (reasons.includes(checking) ? checking : reasons[0])
  useEffect(() => {
    if (blocked) return
    let active = true
    setState((prev) => ({ ...prev, loading: true }))
    request
      .current({ op: 'topology.' + mode, namespace })
      .then((data) => {
        if (active) setState({ data, at: new Date().toLocaleTimeString() })
      })
      .catch((e) => {
        if (active)
          setState((prev) => ({ ...prev, loading: false, error: e.message }))
      })
    return () => {
      active = false
    }
  }, [mode, context, config, namespace, version, blocked])
  const data = state.data
  const linked = connected(activeOrigin ? obj : undefined, pods)
  const initial = tabFor[origin?.kind] || first || names[0]
  const unresolved =
    network &&
    origin &&
    data &&
    !data.services.some((s) => linked('services', s)) &&
    data.unresolved.some((p) => linked('unresolved', p))
  const tab = chosenTab || (unresolved ? 'unresolved' : initial)
  const options = optionsFor(data, tab)
  const pick = picks[tab]
  const selected = pick
    ? options.find(
        (o) =>
          o.id === pick.id &&
          (!pick.uid || pick.uid === o.uid) &&
          (!pick.related || linked(tab, o.x)),
      )
    : origin
      ? options.find(({ x }) => linked(tab, x))
      : options[0]
  const item = selected?.x
  const current = JSON.stringify([tab, selected?.id, item?.uid])
  useLayoutEffect(() => {
    if (modal) visits.set(modal, visit)
    visit.tab = tab
    visit.picks = picks
    if (!item) return
    // Pin implicit matches too. Never silently switch to the next row (or
    // another object at the same name) when a list refresh loses the pick.
    if (!chosenTab) setTab(tab)
    if (!pick || (!pick.uid && item.uid))
      setPicks((prev) => ({
        ...prev,
        [tab]: {
          id: selected.id,
          uid: item.uid,
          name: key(item),
          related: pick?.related ?? (!pick && !!origin),
        },
      }))
    const el = area.current
    el.scrollTop = visit.scroll.get(current) || 0
    return () => {
      visit.scroll.set(current, el.scrollTop)
    }
  }, [current, modal, visit, picks])
  useEffect(() => {
    publish?.({
      kind: item ? item.resource || resourceFor[tab] : '',
      name: item?.name || '',
      uid: item?.uid || '',
      namespace: item?.namespace ?? namespace,
      view: network ? 'Network paths' : 'Storage',
      tab: tabs[tab],
    })
  }, [publish, item, namespace, network, tab, tabs])
  const choose = (next, value) => {
    setTab(next)
    if (value) {
      const match = optionsFor(data, next).find((o) => o.id === value)
      setPicks((prev) => ({
        ...prev,
        [next]: {
          id: value,
          uid: match?.uid,
          name: match ? key(match.x) : value,
        },
      }))
    }
  }
  const missing =
    !network &&
    tab === 'claims' &&
    !pick &&
    data?.missing?.filter((p) => linked('missing', p))
  function emptyState() {
    const target =
      pick ||
      (origin &&
      tabFor[origin.kind] === tab &&
      ![
        'GatewayClass',
        'VolumeSnapshotClass',
        'VolumeSnapshotContent',
      ].includes(origin.kind)
        ? {
            id: key(origin),
            uid: origin.uid,
            name: origin.kind + ' ' + key(origin),
          }
        : null)
    if (target) {
      const replacement = options.find((o) => o.id === target.id)
      if (
        replacement &&
        target.uid &&
        replacement.uid &&
        replacement.uid !== target.uid
      )
        return (
          target.name +
          ' has been replaced. The new object has a different UID.'
        )
      if (replacement && activeOrigin)
        return target.name + ' is no longer linked to ' + key(origin) + '.'
      return target.name + ' is missing or unreadable in this scope.'
    }
    const kind = tabs[tab].toLowerCase()
    if (!origin) return 'No visible ' + kind + ' in this scope.'
    if (!activeOrigin)
      return key(origin) + ' is unavailable or has been replaced.'
    return (
      'No matching ' +
      kind +
      ' for ' +
      origin.kind +
      ' ' +
      key(origin) +
      ' in this scope.'
    )
  }
  const warnings = [state.error, ...(data?.warnings || [])].filter(Boolean)
  const finish = (result, values) => {
    if (result) {
      notify(result)
      const name = values.claimName || values.snapshotName
      if (name)
        choose(
          values.claimName ? 'claims' : 'snapshots',
          draft.target.namespace + '/' + name,
        )
      reload((n) => n + 1)
      refresh()
    }
    setDraft(null)
  }
  const evidence = () =>
    ask(
      JSON.stringify(
        {
          scope: [context, namespace],
          observedAt: state.at,
          view: tab,
          selection: item,
          warnings,
        },
        null,
        2,
      ),
    )
  return (
    <div className="tp-root">
      <div className="tp-head">
        <small title={context + ' / ' + (namespace || 'All namespaces')}>
          {tab === 'services' && item
            ? join([
                count(item.paths.length, 'backend reference'),
                count(item.pods.length, 'pod'),
                count(item.policies.length, 'policy', 'policies'),
              ])
            : tab === 'claims' && item
              ? join([
                  item.phase,
                  count(item.pods.length, 'pod reference'),
                  count(
                    data.snapshots.filter(
                      (s) =>
                        s.claim === item.name && s.namespace === item.namespace,
                    ).length,
                    'snapshot',
                  ),
                ])
              : context + ' / ' + (namespace || 'All namespaces')}
        </small>
        <button
          title="Ask an agent"
          aria-label="Ask an agent"
          className="bare icon"
          disabled={!item}
          onClick={evidence}
        >
          <Sparkles size={16} />
        </button>
        <Permit reason={blocked}>
          <button
            title="Refresh"
            aria-label="Refresh"
            className="bare icon"
            disabled={state.loading}
            onClick={() => reload((n) => n + 1)}
          >
            <RefreshCw size={16} />
          </button>
        </Permit>
      </div>
      <div className="tp-tabs">
        {Object.entries(tabs).map(([k, title], i) => (
          <Permit key={k} reason={reasons[i]}>
            <button aria-pressed={k === tab} onClick={() => choose(k)}>
              {title}
              <small>{data?.[k]?.length ?? '·'}</small>
            </button>
          </Permit>
        ))}
      </div>
      <select
        aria-label={'Choose ' + tabs[tab]}
        value={selected?.id || ''}
        disabled={!options.length}
        onChange={(e) => choose(tab, e.target.value)}
      >
        {!item && (
          <option disabled value="">
            {state.loading
              ? 'Loading…'
              : options.length
                ? 'Choose ' + tabs[tab].toLowerCase()
                : 'No visible ' + tabs[tab].toLowerCase()}
          </option>
        )}
        {options.map(({ x, id }) => (
          <option key={id} value={id}>
            {key(x)}
            {tab === 'unresolved'
              ? ' → ' + x.namespaceRef + '/' + x.service
              : ''}
          </option>
        ))}
      </select>
      <div
        className="tp-scroll"
        ref={area}
        key={current}
        aria-busy={!!state.loading}
      >
        {blocked && blocked !== checking ? (
          <div className="tp-empty">{blocked}</div>
        ) : item ? (
          network ? (
            <NetworkView
              item={item}
              tab={tab}
              data={data}
              open={openResource}
              choose={choose}
            />
          ) : (
            <StorageView
              item={item}
              tab={tab}
              data={data}
              open={openResource}
              choose={choose}
              locked={!!state.loading || !!state.error}
              act={(op, target, claim) => setDraft({ op, target, claim, data })}
            />
          )
        ) : state.loading && !data ? (
          <Wave label="Reading data" />
        ) : (
          <div className="tp-empty">
            {network ? <Network size={30} /> : <HardDrive size={30} />}
            {state.error
              ? 'Unable to load this view'
              : tab === 'snapshots' && !data?.snapshotAPI
                ? 'VolumeSnapshot API unavailable'
                : tab === 'gateways' && !data?.gatewayAPI
                  ? 'Gateway API unavailable'
                  : emptyState()}
            {!state.loading &&
              missing &&
              missing.map((p) => (
                <small key={p.uid + '/' + p.volume}>
                  {p.claim} · {p.reason}
                </small>
              ))}
            {!state.loading && options.length > 0 && (
              <small>Choose a resource above to inspect it separately.</small>
            )}
          </div>
        )}
      </div>
      <div className="tp-head tp-status">
        <small>
          {state.loading
            ? 'Refreshing…'
            : state.at
              ? (state.error ? 'Stale · ' : 'Updated ') + state.at
              : 'Unavailable'}
        </small>
        {warnings.length > 0 && (
          <button
            className="bare gold"
            onClick={() => setDraft({ op: 'warnings', warnings })}
          >
            <CircleAlert size={14} />
            {state.error ? 'Details' : 'Partial data'}
          </button>
        )}
      </div>
      {draft && (
        <Overlay
          draft={draft}
          scope={scope}
          data={draft.data}
          call={call}
          finish={finish}
        />
      )}
    </div>
  )
}
