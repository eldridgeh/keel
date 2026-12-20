import {
  Activity,
  CalendarClock,
  ChartNoAxesCombined,
  FileSliders,
  Gauge,
  HardDrive,
  History,
  KeyRound,
  Network,
  Plug,
  Server,
  SlidersHorizontal,
  SquareCode,
} from 'lucide-react'

export const views = {
  overview: ['Cluster overview', Gauge],
  monitoring: ['Monitoring', Activity],
  setup: ['Monitoring setup', Plug],
  access: ['Permissions', KeyRound],
  storage: ['Storage', HardDrive],
  network: ['Network paths', Network],
  node: ['Node details', Server],
  scheduling: ['Scheduling', SlidersHorizontal],
  scaling: ['Autoscaling', ChartNoAxesCombined],
  jobs: ['Job history', CalendarClock],
  data: ['Edit keys', FileSliders],
  schema: ['Resource schema', SquareCode],
  timeline: ['Timeline', History],
}
const kinds = {
  node: ['Node'],
  scheduling: ['Pod'],
  scaling: [
    'HorizontalPodAutoscaler',
    'Deployment',
    'ReplicaSet',
    'StatefulSet',
    'ReplicationController',
  ],
  jobs: ['Job', 'CronJob'],
  data: ['ConfigMap', 'Secret'],
  access: [
    'Role',
    'ClusterRole',
    'RoleBinding',
    'ClusterRoleBinding',
    'ServiceAccount',
  ],
  storage: [
    'PersistentVolumeClaim',
    'PersistentVolume',
    'StorageClass',
    'VolumeSnapshot',
    'VolumeSnapshotClass',
    'VolumeSnapshotContent',
  ],
  network: [
    'Gateway',
    'GatewayClass',
    'HTTPRoute',
    'GRPCRoute',
    'TCPRoute',
    'TLSRoute',
    'UDPRoute',
    'Ingress',
    'Service',
    'EndpointSlice',
    'NetworkPolicy',
  ],
}
const known = new Set([
  'apps',
  'batch',
  'extensions',
  'rbac.authorization.k8s.io',
  'autoscaling',
  'policy',
  'storage.k8s.io',
  'networking.k8s.io',
  'coordination.k8s.io',
  'discovery.k8s.io',
  'metrics.k8s.io',
  'scheduling.k8s.io',
  'events.k8s.io',
  'admissionregistration.k8s.io',
  'certificates.k8s.io',
  'node.k8s.io',
  'apiregistration.k8s.io',
  'flowcontrol.apiserver.k8s.io',
  'resource.k8s.io',
])
export function resourceViews(obj, kind) {
  if (!obj) return []
  const result = []
  const group = kind.split('.').slice(1).join('.')
  const workload = [
    'Pod',
    'Deployment',
    'StatefulSet',
    'DaemonSet',
    'ReplicaSet',
    'Job',
    'CronJob',
    'ReplicationController',
  ].includes(obj.kind)
  if (workload && obj.kind !== 'ReplicationController') result.push('timeline')
  for (const [mode, names] of Object.entries(kinds))
    if (names.includes(obj.kind)) result.push(mode)
  if (group && !known.has(group)) result.push('schema')
  if (workload) result.push('network', 'storage')
  return result
}
