# Keel for Kubernetes

Follow a request from Service to Pod, see why a rollout stalled, and bring the evidence into an Orca conversation. Keel runs on your Orca host and uses the Kubernetes access you already have.

![A Deployment with one failing Pod, a workload map, usage samples and recent logs](assets/cover.png)

The screenshots show the bundled panel with synthetic data from the browser tests. The installed plugin connects to your own clusters.

## Install

With Orca 1.4.315 or later on macOS or Linux, install from Git and use `git@github.com:eldridgeh/keel.git`. Or run the following on macOS with Git access to the repository.

```sh
orca plugin install git@github.com:eldridgeh/keel.git
```

On Linux, use `orca-ide` for the CLI name. Orca shows the requested access and the approval command for that exact build. Open **Keel** in the sidebar. Add a working kubeconfig and choose a context. The panel, Kubernetes SDK, terminal and MCP server ship together. No separate installation of Node.js, npm, kubectl, a terminal app or Helm is needed.

The [official Kubernetes JavaScript SDK](https://github.com/kubernetes-client/javascript) runs in Orca's separate worker. Discovery and resource operations use authenticated asynchronous requests. Logs stream over HTTP, and Pod terminals and port forwards use WebSockets. No Kubernetes command line runs in the panel or worker.

## Connect a cluster

Use **Cluster tools → Kubeconfig**. Leave the path blank for the usual default, `~/.kube/config`. A host path can point to one file or a path list separated by colons on macOS and Linux or semicolons on Windows. Keel supplies the context and namespace per operation. It leaves your current context alone.

**Import a copy** accepts pasted YAML and saves a separate file under `~/.kube/keel/` on the Orca host. On POSIX systems the file is created with mode 0600. The import stays there until you remove that file. Use embedded certificates or absolute paths. Credentials, helpers and network routes must work on that host, including inside a VM. Orca filters the worker environment, so interactive shell exports such as cloud credentials may be absent. Only use trusted configurations because they can execute credential helpers.

A self-contained config with a bearer token or client certificate works directly. If your config uses an external login command, the specified helper and login must already work on the host. For example, an [EKS exec config](https://docs.aws.amazon.com/eks/latest/userguide/create-kubeconfig.html) that invokes `aws eks get-token` requires the AWS CLI. A k3s config copied from another machine needs a reachable server address and a matching certificate.

Live CPU and memory samples in Overview use the Kubernetes Metrics API. The timeline can also query a metrics store. Keel works without either source and never deploys monitoring on connection.

## Investigate and act

- **Browse** by context, namespace or resource kind, including discovered custom resources. Filter with `/` or `Cmd/Ctrl+K`. Use **Needs attention** for unhealthy or pending objects. The arrow or `Alt+Left` returns to the previous selection.
- **Overview** connects selectors to Pods. Open the Service to see EndpointSlice readiness and ports. Choose a Pod to see container status, restarts, resource limits and recent logs. Metrics accumulate while viewed. The 15-minute, one-hour and six-hour windows cover samples observed in this panel session.
- **Logs** can follow a workload, select a container, fetch previous logs, filter levels, search, inspect JSON, copy or save. Event inspection includes the workload and related Pods in its namespace. Desktop Orca supplies the save dialog.
- **YAML** shows the live manifest. Edit it or open **Apply a manifest** from cluster tools. Review the server-side dry run before applying. Keel uses server-side apply and reports field ownership conflicts. **Revisions** compares retained Deployment ReplicaSet templates and can request a rollback. A command receipt does not establish rollout health.
- **Resource actions** include scale, restart, run a CronJob now, delete, execute a command, open an interactive Pod shell inside Keel, and forward a TCP port. Forwards listen on the Orca host's loopback interface until stopped or the worker exits. When Orca runs in a VM, that listener belongs to the VM.
- **Helm** browses releases and history, reads values, installs, upgrades, rolls back and uninstalls releases. Manage chart repositories in the same dialog. First use downloads [Helm 3.22.2](https://github.com/helm/helm/releases/tag/v3.22.2) from `get.helm.sh`, verifies the pinned archive and executable digests and caches it in `~/.cache/keel/helm/`. Later calls verify and reuse that private copy. Other features work without the download.

![Combined pod logs with severity and structured entries](assets/logs.png)

## Cluster and resource views

Open **Cluster tools** in the top bar. The same menu works when the Orca sidebar is narrow. Resource-specific views also appear under **Resource actions**. Back and Escape return to the previous view.

| View | What it shows and does |
| --- | --- |
| Cluster overview | Node readiness and pressure, current usage, requests, capacity and pending or unhealthy Pods across namespaces. Select a node to edit labels or taints, cordon, uncordon or drain. Drain makes one pass with the Eviction API and reports blocked, skipped and remaining Pods. |
| Scheduling | Compare a Pod with each node using requests, available capacity, selectors, affinity and tolerations. Kubernetes events supply the scheduler's explanation. Local estimates cannot reproduce binding, preemption or custom scheduler decisions. |
| Network paths | Follow declared Ingress and Gateway API routes through Services and EndpointSlices to Pods and selecting NetworkPolicies. These are configuration relationships. Actual traffic can differ. |
| Storage | Follow claims, volumes, StorageClasses and snapshots. Expand a supported claim, request a snapshot or restore to a new claim. Snapshot APIs and a compatible CSI driver must exist. |
| Permissions | Inspect your namespace rules, trace role bindings, or check a verb against a named resource and subresource. A named subject check requires SubjectAccessReview access and evaluates the supplied groups. |
| Autoscaling and Job history | Inspect HPA targets, current utilization and retained scale events. Inspect Jobs and CronJobs, change a schedule, suspend, resume, or launch a new execution. |
| Edit keys and Resource schema | Edit ConfigMap and Secret keys with version checks. Custom resource views use the installed CRD schema and printer columns. Complex values use JSON. Review a server dry run before saving a custom field. |

## Monitoring and incident history

Open **Monitoring** to discover sources using the current Kubernetes connection. Keel looks for conventional Service names, labels and ports. It reports inaccessible or unavailable sources separately. Service queries need access to the Kubernetes Service proxy. Kubelet reads use the node proxy. The cluster still enforces access. A namespace in the header does not constrain a custom PromQL or LogsQL query. Include the appropriate labels in the query.

- **Sources** lists Metrics Server, Node Exporter, kube-state-metrics and kubelet/cAdvisor. Inspect live samples without a time-series store. A Node Exporter Service can return a different node on each request.
- **Metrics**, **Logs** and **Traces** query Prometheus or VictoriaMetrics, VictoriaLogs, and the VictoriaTraces Jaeger API. **Alerts** shows Alertmanager alerts and silences, with controls to create and expire silences.
- **Timeline** combines retained workload events, rollout revisions, configuration metadata, container exits, logs and historical CPU, memory and throttling. It follows owner UIDs and uses up to 25 retained Pods for history. Time-series and log correlation depend on labels and retention. Keel reports missing evidence and falls back to Kubernetes logs where possible. It has no independent history database.

![Incident timeline for a checkout deployment with CPU throttling, restarts and logs](assets/timeline.png)

### Optional setup

**Monitoring → Set up monitoring** lists eight upstream Helm charts. Select a missing component, review its version, namespace, release name and values, and choose **Review changes**. Keel verifies the archive digest and renders a local resource inventory. **Install chart** submits the release after a fresh discovery check. Manage upgrades and removal under **Helm**. Cluster administrators can also install components independently.

![Monitoring setup catalog with existing sources and an available chart](assets/monitoring.png)

The catalog includes Metrics Server, Node Exporter, kube-state-metrics, Prometheus, VictoriaMetrics, VictoriaLogs, VictoriaTraces and Alertmanager. Kubelet is part of the node. Prometheus installs its server separately so that it does not also deploy exporters or Alertmanager. The Victoria charts deploy single-node stores. They need data from your scrapers, log collectors and instrumented applications. Notifications require alert rules and configured receivers. A reachable backend can be empty. Preview downloads come from the [Kubernetes](https://kubernetes-sigs.github.io/metrics-server/), [Prometheus Community](https://prometheus-community.github.io/helm-charts/) and [VictoriaMetrics](https://victoriametrics.github.io/helm-charts/) chart projects. Versions and SHA-256 digests are in [the catalog](src/monitor.mjs).

## Agents and MCP

**Ask agent** opens a draft. Choose a local bot or a workspace agent. Add events, recent logs or a revision diff where available. Actions on individual views can include that view's excerpt. **Preview handoff** gathers the requested evidence into an editable message. Copy it or choose **Send**. A bot receives a one-time automation scheduled about 30 seconds ahead with results in chat. Keel looks for Orca's own bot command in the application and on the host. A workspace handoff starts an agent configured on that workspace's host through Orca's launch API.

![Agent handoff with selectable evidence](assets/handoff.png)

Keel contributes **keel-kubernetes** under **Settings → MCP servers → From plugins**. Choose which agents and workspaces should have these tools. On macOS and Linux, the built-in `sh` launches the packaged stdio server with Orca's Node runtime. The MCP launcher requires a POSIX shell. There is no HTTP listener, npm download or separate daemon for MCP.

The server uses the panel's kubeconfig on the same host. The worker writes its runtime paths and the last saved selection under `~/.config/keel/` for the same OS user. This metadata is shared across profiles for that user. A remote VM has its own home directory. The server reads the selection on each call, and cluster operations take an explicit context.

- `keel_selection` reports the last panel view, its namespace and the underlying resource selection, including its UID. `keel_contexts` lists available contexts without credentials.
- Agents can discover resources, read objects and logs, inspect events, compare manifests, query metrics and examine Helm releases.
- Tools can also execute commands, apply or delete resources, scale, restart, roll back and start a Job. Enabling MCP grants direct tool access within the selected kubeconfig's permissions. The review step in **Ask agent** applies to the outgoing message only.

The bundled server advertises 71 tools. The panel and agents share the same implementation for every new view.

| MCP family | Typical use |
| --- | --- |
| `keel_fleet_*` | Inspect capacity, explain a pending Pod or manage a node. |
| `keel_topology_*` | Trace network paths and storage, expand a PVC, take a snapshot or restore it. |
| `keel_access_*` | Check permissions, inspect rules and resolve bindings. |
| `keel_objects_*` | Inspect scaling and jobs, manage schedules, read or edit keys and custom fields. |
| `keel_telemetry_*` | Discover sources, inspect samples, run queries, investigate an incident and manage silences. |
| `keel_monitor_*` | List optional components, preview an installation and install the reviewed chart. |

For example, an agent can call `keel_selection`, then `keel_telemetry_investigate` with the selected context, namespace, kind, name and UID. For setup, `keel_monitor_catalog` lists charts. `keel_monitor_preview` returns the plan and a confirmation value tied to its inputs. `keel_monitor_install` requires the same inputs and confirmation. The token checks consistency. An agent with tool access can obtain and use it directly. Orca controls which agents have access. General Helm operations and repository changes are also available through MCP. Port forwards started over MCP last for that server session and are separate from panel forwards.

## Access and data

Keel is a trusted worker running as your OS user. It asks Orca for plugin storage, workspace reads and agent launches. Kubernetes authorization is enforced by the cluster. The plugin can perform real writes, including applying manifests and removing resources. The worker keeps navigation settings in Orca's plugin storage and runs local processes for Helm, configured credential helpers and bot handoffs. Logs and sample history are held in memory. Keel has no hosted backend, user analytics or account. Optional monitoring systems store the data sent to them according to their own settings.

Agent drafts exclude raw Secret evidence and kubeconfig file contents. An agent with MCP access can read Secrets directly if its kubeconfig permits that. Logs, diffs, other manifests and paths can still reveal private information. Check the final text before sending. The local bot CLI receives the prompt as an argument. Orca and the chosen provider may retain messages and automation history.

## Develop

Contributors can rebuild with Node.js 24. The browser check uses an existing Chromium executable. Tests use loopback API and WebSocket fixtures, local MCP stdio and fake agent destinations. The optional Helm archive test runs when `KEEL_TEST_HELM_ARCHIVE` points to the official archive for this host.

```sh
npm ci
npm run build
npm test
CHROMIUM=/path/to/chromium npm run test:ui
orca plugin validate .
```

To inspect a clean install tree, extract the committed files to a new directory. This keeps npm symlinks and binaries out of the plugin. Run the following after committing the bundle.

```sh
stage=$(mktemp -d)
git archive HEAD | tar -x -C "$stage"
orca plugin inspect "$stage"
orca plugin release-entry .
```

[entry.mjs](entry.mjs) starts the [worker](main.mjs). The build bundles it and the [MCP server](mcp.mjs) into `runtime/`. The [panel source](ui/) builds into one HTML file for desktop and browser clients. See [AGENTS.md](AGENTS.md) for interaction conventions and [THIRD_PARTY.md](THIRD_PARTY.md) for notices.

## Publishing

The community directory indexes a public repository with the `orca-plugin` topic and a version tag matching the manifest. This version corresponds to `v1.1.0`. See [Orca's listing requirements](https://orca.dev/plugins/add) and [Keel's listing status](https://orca.dev/plugins/eldridgeh/keel).

[Apache License 2.0](LICENSE)
