import Wave from './Wave.jsx'
import {
  Permit,
  anyOf,
  checking,
  need,
  usePermission,
  usePermissions,
} from './Permissions.jsx'
import React, { useState, useMemo, useEffect } from 'react'
import {
  ArrowRight,
  CircleCheck,
  CircleX,
  ShieldCheck,
  Info,
  Search,
  Users,
  ExternalLink,
} from 'lucide-react'
import './Access.css'

const join = (xs) => xs?.join(', ') || '–'
const review = (resource) => need('create', resource + '.authorization.k8s.io')
const rbac = (kind) => kind.toLowerCase() + 's.rbac.authorization.k8s.io'
const canBrowse = (item) =>
  item && need('list', rbac(item.kind), item.namespace)
function Rules({ rows }) {
  return (
    <div className="ka-rules">
      {rows.map((r, i) => (
        <div key={i}>
          <div>
            <strong>{join(r.resources || r.nonResourceURLs)}</strong>
            <small>
              {r.nonResourceURLs
                ? 'Non-resource URL'
                : join(r.apiGroups?.map((g) => g || 'core'))}
            </small>
          </div>
          <div>
            <span className="blue">{join(r.verbs)}</span>
            {r.resourceNames?.length > 0 && (
              <small>Only {join(r.resourceNames)}</small>
            )}
          </div>
        </div>
      ))}
    </div>
  )
}
function Check({ scope, resources, call, notify, namespaces }) {
  const [draft, set] = useState({
    kind: scope.kind || 'pods',
    verb: 'get',
    namespace: scope.namespace,
    name: scope.name,
    subresource: '',
    subject: '',
    groups: '',
  })
  const [result, show] = useState(null)
  const [busy, wait] = useState(false)
  const blocked = usePermission(
    review(
      draft.subject.trim()
        ? 'subjectaccessreviews'
        : 'selfsubjectaccessreviews',
    ),
  )
  const change = (k, v) => {
    show(null)
    set({
      ...draft,
      [k]: v,
      ...(k === 'kind'
        ? { name: '', subresource: '' }
        : k === 'verb' && ['list', 'watch', 'deletecollection'].includes(v)
          ? { name: '' }
          : {}),
    })
  }
  const namespaced = resources.find(
    (r) => r.resource === draft.kind,
  )?.namespaced
  const field = (k, label, placeholder, attrs = {}) => (
    <label className="stack">
      {label}
      <input
        value={draft[k]}
        placeholder={placeholder}
        onChange={(e) => change(k, e.target.value)}
        {...attrs}
      />
    </label>
  )
  async function submit(e) {
    e.preventDefault()
    if (blocked || busy) return
    wait(true)
    show(null)
    try {
      const groups = draft.groups.trim()
        ? draft.groups
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : undefined
      const r = await call({
        ...draft,
        subject: draft.subject.trim(),
        op: 'access.check',
        namespace: namespaced === false ? '' : draft.namespace,
        groups,
      })
      show(r)
    } catch (e) {
      notify(e, true)
    } finally {
      wait(false)
    }
  }
  const Status = result?.allowed ? CircleCheck : result?.denied ? CircleX : Info
  return (
    <form onSubmit={submit}>
      <fieldset className="ka-form" disabled={busy}>
        <label className="stack">
          Verb
          <select
            value={draft.verb}
            onChange={(e) => change('verb', e.target.value)}
          >
            {[
              'get',
              'list',
              'watch',
              'create',
              'update',
              'patch',
              'delete',
              'deletecollection',
              'bind',
              'escalate',
              'impersonate',
            ].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        {field('kind', 'API resource', 'pods', {
          list: 'ka-resources',
          required: true,
        })}
        <datalist id="ka-resources">
          {resources.map((r) => (
            <option key={r.resource}>{r.resource}</option>
          ))}
        </datalist>
        {field('namespace', 'Namespace', 'Cluster-wide', {
          list: 'ka-namespaces',
          disabled: namespaced === false,
          value: namespaced === false ? '' : draft.namespace,
        })}
        {field('name', 'Resource name', 'Any name')}
        {field('subresource', 'Subresource', 'e.g. log, exec, scale')}
        {field('subject', 'Review as', 'My current identity')}
        {field('groups', 'Groups for named user', 'Comma-separated groups', {
          disabled: !draft.subject,
        })}
        <Permit reason={blocked}>
          <button className="primary" disabled={busy}>
            <ShieldCheck size={17} />
            {busy ? 'Checking…' : 'Check access'}
          </button>
        </Permit>
      </fieldset>
      <p className="muted">
        A named subject requires SubjectAccessReview access. Supply its groups,
        or leave groups blank for a service account to use its standard groups.
      </p>
      <div role="status" className="ka-verdict">
        {result && (
          <div className="stack fade">
            <strong
              className={
                'row ' +
                (result.allowed ? 'green' : result.denied ? 'red' : 'gold')
              }
            >
              <Status size={19} />
              {result.allowed
                ? 'Allowed'
                : result.denied
                  ? 'Denied'
                  : 'No authorization granted'}
            </strong>
            {result.reason && <span>{result.reason}</span>}
            {result.evaluationError && <small>{result.evaluationError}</small>}
          </div>
        )}
      </div>
    </form>
  )
}
function Bindings({ result, filter, openResource }) {
  const [focus, select] = useState('')
  const match =
    result?.bindings?.filter((b) =>
      JSON.stringify(b).toLowerCase().includes(filter.toLowerCase()),
    ) || []
  const b = match.find((x) => x.name + '@' + x.namespace === focus) || match[0]
  const role = result?.roles[b?.roleKey]
  const open = (x) => openResource(rbac(x.kind), x.name, x.namespace)
  return b ? (
    <div className="ka-map">
      <div className="ka-links">
        {match.map((x) => (
          <button
            key={x.name + '@' + x.namespace}
            aria-pressed={x === b}
            onClick={() => select(x.name + '@' + x.namespace)}
          >
            <span>
              {x.name}
              <small>{x.namespace || 'Cluster-wide'}</small>
            </span>
          </button>
        ))}
      </div>
      <div className="ka-path stack" key={b.name + '@' + b.namespace}>
        <div>
          <small>Subjects</small>
          {b.subjects.map((s, i) => (
            <div className="row" key={i}>
              <Users size={15} className="muted" />
              {s.kind} · {s.namespace ? s.namespace + '/' : ''}
              {s.name}
            </div>
          ))}
          {!b.subjects.length && 'None'}
        </div>
        <div className="ka-flow">
          <Permit checks={canBrowse(b)}>
            <button onClick={() => open(b)}>
              <span>
                <small>
                  {b.kind} · {b.namespace || 'Cluster'}
                </small>
                {b.name}
              </span>
              <ExternalLink size={14} />
            </button>
          </Permit>
          <ArrowRight size={16} className="muted" />
          <Permit checks={canBrowse(role)}>
            <button onClick={() => open(role)} disabled={!role}>
              <span>
                <small>{b.roleRef.kind}</small>
                {b.roleRef.name}
              </span>
              <ExternalLink size={14} />
            </button>
          </Permit>
        </div>
        {role ? (
          <Rules rows={role.rules} />
        ) : (
          <span className="gold">
            Role unavailable. Check the binding or your access.
          </span>
        )}
      </div>
    </div>
  ) : (
    <div className="empty">No matching bindings available</div>
  )
}
export default function Access({
  mode,
  scope,
  resources,
  call,
  notify,
  openResource,
  namespaces = [],
  obj,
}) {
  const isRole = [
    'Role',
    'ClusterRole',
    'RoleBinding',
    'ClusterRoleBinding',
    'ServiceAccount',
  ].includes(obj?.kind)
  const [tab, choose] = useState(
    isRole ? 'Bindings' : scope.namespace ? 'My rules' : 'Check access',
  )
  const [namespace, ns] = useState(scope.namespace)
  const [filter, search] = useState(isRole ? scope.name : '')
  const [state, load] = useState({})
  const [reload, retry] = useState(0)
  const rules = tab === 'My rules'
  // Role and identity lookups are optional. Either binding list is useful.
  const [rulesReason, bindingsReason] = usePermissions([
    review('selfsubjectrulesreviews'),
    anyOf(
      need('list', rbac('RoleBinding'), namespace),
      need('list', rbac('ClusterRoleBinding')),
    ),
  ])
  const reasons = { 'My rules': rulesReason, Bindings: bindingsReason }
  const blocked = reasons[tab]
  const key = JSON.stringify([tab, namespace, reload])
  const { result, failed } = state.key === key ? state : {}
  useEffect(() => {
    if (blocked || tab === 'Check access' || (rules && !namespace)) return
    let live = true
    const timer = setTimeout(
      () =>
        call({ op: rules ? 'access.rules' : 'access.bindings', namespace })
          .then((result) => {
            if (live) load({ key, result })
          })
          .catch((e) => {
            if (live) {
              load({ key, failed: true })
              notify(e, true)
            }
          }),
      180,
    )
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [call, key, notify, blocked])
  const rows = useMemo(
    () =>
      [
        ...(result?.resourceRules || []),
        ...(result?.nonResourceRules || []),
      ].filter((r) =>
        JSON.stringify(r).toLowerCase().includes(filter.toLowerCase()),
      ),
    [result, filter],
  )
  const warning =
    result?.gaps?.map((g) => g.resource + ' · ' + g.message).join('\n') ||
    result?.evaluationError ||
    result?.identity?.error
  return (
    <div className="ka-wrap">
      <div className="ka-tabs">
        {['My rules', 'Check access', 'Bindings'].map((t) => (
          <Permit key={t} reason={reasons[t]}>
            <button
              aria-pressed={t === tab}
              onClick={() => {
                choose(t)
                search('')
              }}
            >
              {t}
            </button>
          </Permit>
        ))}
      </div>
      <datalist id="ka-namespaces">
        {namespaces.map((n) => (
          <option key={n}>{n}</option>
        ))}
      </datalist>
      {tab === 'Check access' ? (
        <div className="ka-scroll">
          <Check {...{ scope, resources, call, notify, namespaces }} />
        </div>
      ) : (
        <>
          <div className="ka-controls">
            <input
              list="ka-namespaces"
              value={namespace}
              aria-label="Review namespace"
              placeholder={rules ? 'Namespace' : 'All namespaces'}
              onChange={(e) => ns(e.target.value)}
            />
            <label className="row find">
              <Search size={15} />
              <input
                value={filter}
                onChange={(e) => search(e.target.value)}
                placeholder={
                  rules
                    ? 'Filter resources or verbs'
                    : 'Filter subjects or roles'
                }
                aria-label="Filter access"
              />
            </label>
          </div>
          <div className="ka-meta row">
            <small className="grow">
              {rules
                ? (result?.identity?.username || 'Current identity') +
                  ' · ' +
                  rows.length +
                  ' rules'
                : 'Bindings connect subjects to roles. Check access for an exact decision.'}
            </small>
            {(result?.incomplete || warning) && (
              <button
                className="bare gold"
                onClick={() =>
                  notify(
                    warning || 'Kubernetes returned a partial list of rules.',
                    true,
                  )
                }
              >
                Partial results <Info size={14} />
              </button>
            )}
          </div>
          <div className="ka-scroll">
            {blocked === checking ? (
              <Wave label="Checking permissions" />
            ) : blocked ? (
              <div className="empty">{blocked}</div>
            ) : rules && !namespace ? (
              <div className="empty">
                Choose a namespace to review your rules.
              </div>
            ) : failed ? (
              <button onClick={() => retry(reload + 1)}>Retry</button>
            ) : !result ? (
              <Wave label="Reading permissions" />
            ) : rules ? (
              rows.length ? (
                <Rules rows={rows} />
              ) : (
                <div className="empty">No matching rules reported</div>
              )
            ) : (
              <Bindings
                result={result}
                filter={filter}
                openResource={openResource}
              />
            )}
          </div>
        </>
      )}
    </div>
  )
}
