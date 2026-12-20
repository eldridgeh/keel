# Keel for Kubernetes

Follow a request from Service to Pod, see why a rollout stalled, and bring the evidence into an Orca conversation. Keel runs on your Orca host and uses the Kubernetes access you already have.

![A Deployment with one failing Pod, a workload map, usage samples and recent logs](assets/cover.png)

The screenshots show the bundled panel with synthetic data from the browser tests. The installed plugin connects to your own clusters.

## Install

For automatic updates in Orca 1.4.315 or later, add `git@github.com:eldridgeh/keel.git` as a **catalog source** on branch `main` in Settings → Plugins. Install Keel from that catalog and enable automatic updates. A direct Git install stays separate from the catalog update channel. If you already installed via Git, switch to the catalog installation. The equivalent macOS commands are

```sh
orca plugin catalog add git@github.com:eldridgeh/keel.git --ref main
orca plugin install eldridgeh.keel
```

On Linux, use `orca-ide` for the CLI name. Orca shows the requested access and the approval command for that exact build. Open **Keel** in the sidebar. Add a working kubeconfig and choose a context. The panel, Kubernetes SDK, terminal and MCP server ship together. No separate installation of Node.js, npm, kubectl, a terminal app or Helm is needed.

The [official Kubernetes JavaScript SDK](https://github.com/kubernetes-client/javascript) runs in Orca's separate worker. Discovery and resource operations use authenticated asynchronous requests. Logs stream over HTTP, and Pod terminals and port forwards use WebSockets. No Kubernetes command line runs in the panel or worker.

## Sidebar and workspace

In Orca Desktop, open a local workspace and click **Open Keel in workspace** in the sidebar header. Keel opens a reusable editor tab in the main area. **Return to Keel sidebar** moves the investigation back. If you hid the sidebar, open Keel there first. Close the editor tab normally to reveal the previous tab. Orca controls the pane widths and tab switch. Keel animates its contents and honors reduced motion.

The handoff carries the context, namespace, resource, tab, filter, navigation history and scroll positions in memory. The destination reconnects and loads fresh data. Sample history starts over. If you close the tab directly, **Resume in sidebar** loads the last saved selection. Remote-only workspaces and browser clients can use the sidebar.

Orca requires `workspace:write` to open editor tabs. The first expansion creates `.keel/.gitignore` and `.keel/Keel.keelview` in the focused workspace. The marker holds a random ID only. Keel never writes cluster details or credentials there. You can remove those two files after closing the tab.

## Connect a cluster

Use **Cluster tools → Kubeconfig**. Leave the path blank for the usual default, `~/.kube/config`. A host path can point to one file or a path list separated by colons on macOS and Linux or semicolons on Windows. Keel supplies the context and namespace per operation. It leaves your current context alone.

If a kubeconfig on disk changes, Keel marks the view stale and stops new cluster operations. Confirm the file and choose **Kubeconfig → Load contexts**. Old dialogs and queued actions cannot follow the changed path to another cluster. Each Helm command uses private temporary copies of the selected files so it sees the same settings even if the originals change during startup. Keel removes those copies when the command finishes.

**Import a copy** accepts pasted YAML and saves a separate file under `~/.kube/keel/` on the Orca host. On POSIX systems the file is created with mode 0600. The import stays there until you remove that file. Use embedded certificates or absolute paths. Credentials, helpers and network routes must work on that host, including inside a VM. Orca filters the worker environment, so interactive shell exports such as cloud credentials may be absent. Only use trusted configurations because they can execute credential helpers.

A self-contained config with a bearer token or client certificate works directly. If your config uses an external login command, the specified helper and login must already work on the host. For example, an [EKS exec config](https://docs.aws.amazon.com/eks/latest/userguide/create-kubeconfig.html) that invokes `aws eks get-token` requires the AWS CLI. A k3s config copied from another machine needs a reachable server address and a matching certificate.

Live CPU and memory samples in Overview use the Kubernetes Metrics API. The timeline can also query a metrics store. Keel works without either source and never deploys monitoring on connection.

## Permissions and contexts

A single kubeconfig can hold several contexts, even different users for the same cluster. **Cluster context** switches the panel to the selected credentials and their default namespace. If your user cannot list namespaces, use **Namespace → Enter name…** to open one you can access. Switching contexts discards the previous permission decisions. [MCP agents can select another context in the same file](#agents-and-mcp).

Keel asks the [Kubernetes authorizer](https://kubernetes.io/docs/reference/access-authn-authz/authorization/#checking-api-access) about an action with a `SelfSubjectAccessReview`. Hover over a disabled control or focus it with the keyboard to see the missing permission. For example, a user who can patch `deployments/scale` may still be unable to patch the Deployment itself. **Cluster tools → Permissions** checks a particular verb, resource, name and subresource.

These are example grants for one namespace. The viewer can read workloads, events and Pod logs. The scaler has those same grants plus permission to scale Deployments. The administrator has full cluster access. A context's name gives it no special rights.

| Action | Viewer | Scaler | Cluster admin |
| --- | :---: | :---: | :---: |
| Browse workloads, events and live workload YAML | ✅ | ✅ | ✅ |
| Read Pod logs and compare Deployment revisions | ✅ | ✅ | ✅ |
| Scale a Deployment | ❌ | ✅ | ✅ |
| Restart, roll back or delete a Deployment | ❌ | ❌ | ✅ |
| Apply workload YAML or start a Job | ❌ | ❌ | ✅ |
| Open a Pod terminal or forward a port | ❌ | ❌ | ✅ |
| Read Secrets or modify configuration | ❌ | ❌ | ✅ |
| Manage Helm releases in the default Secret store | ❌ | ❌ | ✅ |
| Cordon or drain nodes, or install monitoring | ❌ | ❌ | ✅ |

Keel checks the actual identity and target, including named grants, cluster scope, custom resources and subresources. It shares matching checks within the current context and refreshes active decisions every minute. Use **Refresh** to recheck sooner. If Keel cannot verify a permission, the affected control stays disabled and explains why. The identity needs `create` on `selfsubjectaccessreviews.authorization.k8s.io` for automatic checks.

You can open the blank manifest editor before a target is known. Keel checks every document against discovery, including its namespace and name, before enabling **Review diff**. Existing targets require `get` and `patch`. New targets also require `create`. Helm checks release storage for the selected action. Monitoring setup also checks the resources in its rendered plan. Kubernetes makes the final decision on each request. A changed grant, admission rule, or chart-specific resource or hook can still prevent an operation.

## Investigate and act

- **Browse** by context, namespace or resource kind, including discovered custom resources. Filter with `/` or `Cmd/Ctrl+K`. Use **Needs attention** for unhealthy or pending objects. The arrow or `Alt+Left` returns to the previous selection.
- **Live** uses Kubernetes watches for the resource list and selected workloads’ Pods. Lists arrive in pages of 100. Scroll, use **Load more**, or search to fetch additional pages. A plus sign means the count covers only loaded rows. Filtering continues through further pages as needed. A watch can fall back to a 15-second refresh. Cluster totals and relationship queries need the full matching set. The first load uses a wave animation that respects reduced motion.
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
| Cluster overview | Node readiness and pressure, current usage, requests, capacity and pending or unhealthy Pods across namespaces. Select a node to edit labels or taints, cordon, uncordon or drain. Drain uses bounded Eviction API batches. Continue processes the remaining original Pod UIDs. Blocked, skipped and uncertain outcomes are shown separately. |
| Scheduling | Compare a Pod with each node using requests, available capacity, selectors, affinity, topology spread, volumes and tolerations. Inspect Volcano PodGroup and queue evidence where available. Kubernetes events supply the scheduler's explanation. Local estimates cannot reproduce binding, preemption or custom scheduler decisions. |
| Network paths | Follow declared Ingress and Gateway API routes through Services and EndpointSlices to Pods and selecting NetworkPolicies. These are configuration relationships. Actual traffic can differ. |
| Storage | Follow claims, volumes, StorageClasses and snapshots. Expand a supported claim, request a snapshot or restore to a new claim. Snapshot APIs and a compatible CSI driver must exist. |
| Permissions | Inspect your namespace rules, trace role bindings, or check a verb against a named resource and subresource. A named subject check requires SubjectAccessReview access and evaluates the supplied groups. |
| Autoscaling and Job history | Inspect HPA targets, current utilization and retained scale events. Inspect Jobs and CronJobs, change a schedule, suspend, resume, or launch a new execution. |
| Edit keys and Resource schema | Edit ConfigMap and Secret keys with version checks. Custom resource views use the installed CRD schema and printer columns. Nested values support typed forms and JSON editing. Review a server dry run before saving a custom field. |

## Monitoring and incident history

Open **Monitoring** to discover sources using the current Kubernetes connection. Keel looks for conventional Service names, labels and ports. It probes candidates for data and reports inaccessible or unavailable sources separately. Select the Service endpoint to override discovery for a read query. Service queries need access to the Kubernetes Service proxy. Kubelet reads use the node proxy. The cluster still enforces access. A namespace in the header does not constrain a custom PromQL or LogsQL query. Include the appropriate labels in the query.

- **Sources** lists Metrics Server, Node Exporter, kube-state-metrics and kubelet/cAdvisor. Inspect live samples without a time-series store. A Node Exporter Service can return a different node on each request.
- **Metrics**, **Logs** and **Traces** query Prometheus or VictoriaMetrics, VictoriaLogs, and the VictoriaTraces Jaeger API. **Alerts** shows Alertmanager alerts and silences, with controls to create and expire silences.
- **Timeline** combines retained workload events, rollout revisions, configuration metadata, container exits, logs and historical CPU, memory and throttling. It follows owner UIDs and uses up to 25 retained Pods for history. Time-series and log correlation depend on labels and retention. Where a series lacks a Pod UID, Keel flags the weaker match and limits the entire sample window to that Pod’s lifetime. Keel reports missing evidence and falls back to Kubernetes logs where possible. It has no independent history database.

![Incident timeline for a checkout deployment with CPU throttling, restarts and logs](assets/timeline.png)

### Optional setup

**Monitoring → Set up monitoring → Full monitoring setup** prepares one collection pipeline per cluster. Pick the namespace, metrics store and optional webhook, then review the destinations, resources and changes. Keel reuses compatible services, installs missing components and can repair its own resources. The default metrics destination is VictoriaMetrics. Automatic selection can also reuse an existing Prometheus with remote write enabled. Individual chart installation remains available.

![Monitoring setup catalog with existing sources and available components](assets/monitoring.png)

| Signal | Data path |
| --- | --- |
| Current usage | Metrics Server supplies the Kubernetes Metrics API. |
| Historical metrics | vmagent scrapes Node Exporter, kube-state-metrics, kubelet, cAdvisor and collector metrics. It writes to VictoriaMetrics or Prometheus. |
| Pod logs | An OpenTelemetry Collector DaemonSet tails Linux Pod logs and sends them to VictoriaLogs. |
| Traces | Applications send OTLP spans to the in-cluster collector Service, which forwards them to VictoriaTraces. The panel shows the endpoint and protocol for instrumentation. |
| Alerts | vmalert evaluates six rules for failing or missing scrapes, unhealthy nodes, crash loops, unavailable replicas and throttling. Alertmanager can use an existing Secret in the target namespace with a `url` key. Without a receiver, alerts remain visible in the cluster. External Alertmanager routing is left alone. |

**Install monitoring** starts a background job. Closing the dialog leaves the worker running. **View last run** recovers progress in the same worker. A repair checks the live Helm release again during rendering. If its revision, status, chart or values have changed, Keel stops before applying that repair. Review the current cluster again after a partial installation. **Check ingestion** distinguishes ready workloads from recent metrics, Pod logs, spans and healthy rules. An application must emit traces for the span check to pass. These checks do not send a test notification. Individual Helm releases and Keel-managed collectors are separate resources. Removing a release leaves the collectors and any retained volumes in place.

**Cluster access and storage.** Setup inspects workloads and Helm release metadata across namespaces. New stores are single-node deployments and need suitable storage where the chart requests a PVC. Automatic wiring expects internal, selector-backed HTTP Services. vmagent has cluster-wide discovery and [privileged kubelet access through nodes/proxy](https://kubernetes.io/docs/concepts/security/rbac-good-practices/#access-to-kubelet-api), which can permit Pod execution. The collector runs as UID 0 with a read-only mount of `/var/log/pods` on Linux nodes. The internal OTLP receiver accepts unauthenticated traffic. Consider cluster access, log sensitivity and network reachability when reviewing the plan.

Keel checks archive digests for the eight charts from [Kubernetes](https://kubernetes-sigs.github.io/metrics-server/), [Prometheus Community](https://prometheus-community.github.io/helm-charts/) and [VictoriaMetrics](https://victoriametrics.github.io/helm-charts/). See the [chart catalog](src/monitor.mjs), [collector images and configuration](src/collector.mjs) and [ingestion checks](src/pipeline-checks.mjs).

## Agents and MCP

**Ask agent** opens a draft. Choose a local bot or a workspace agent. Add events, recent logs or a revision diff where available. Actions on individual views can include that view's excerpt. **Preview handoff** gathers the requested evidence into an editable message. A Pod-specific handoff uses the selected Pod UID, container and previous-log setting. Workspace drafts show the remaining space against Orca’s 4,096-character limit. Copy the message or choose **Send**. A bot receives a one-time automation scheduled about 30 seconds ahead with results in chat. Keel looks for Orca's own bot command in the application and on the host.

For workspace agents, Keel uses Orca's local CLI to wait for confirmation that the terminal received the prompt. This receipt does not tell you whether the agent read it. If Keel cannot find the CLI, it uses Orca's plugin launch API once. That API can return a terminal ID before delivery finishes, so Keel reports delivery as unconfirmed. A failed or uncertain handoff keeps the draft open. Keel never automatically resends it.

![Agent handoff with selectable evidence](assets/handoff.png)

Keel contributes **keel-kubernetes** under **Settings → MCP servers → From plugins**. Choose which agents and workspaces should have these tools. On macOS and Linux, the built-in `sh` launches the packaged stdio server with Orca's Node runtime. The MCP launcher requires a POSIX shell. There is no HTTP listener, npm download or separate daemon for MCP.

The worker saves its runtime location and panel selection under `~/.config/keel/` for the same OS user. The selected kubeconfig paths resolve on the worker, including default paths. The server detects changes to that profile, the panel context and file metadata. A remote VM has its own home directory. When several profiles exist, the launcher needs the matching `ORCA_USER_DATA_PATH`.

**MCP can use any context in the loaded kubeconfig.** A read-only selection in the panel does not restrict an agent to that identity. An agent can pass a different context to a tool and use its credentials, including administrator credentials. To keep Keel MCP read-only, load only files whose contexts all have read-only access. [Issue #1](https://github.com/eldridgeh/keel/issues/1) tracks restricting MCP to the panel selection.

- `keel_selection` returns the view, resource UID, stale or loading state, and available focus details such as a Pod, container, time range, incident or telemetry endpoint. After a target change, read it again and confirm the intended context. `keel_contexts` lists available contexts without credentials.
- `keel_list` accepts `pageSize` from 1 to 500 and an opaque `continueToken`. Use the same scope, filters and size for the next page. Omitting the page size returns the complete array.
- Agents can discover resources, read objects and logs, inspect events, compare manifests, query metrics and examine Helm releases.
- Tools can also execute commands, apply or delete resources, scale, restart, roll back and start a Job. Enabling MCP grants direct tool access within the selected kubeconfig's permissions. The review step in **Ask agent** applies to the outgoing message only.

The bundled server advertises 75 tools. The panel and agents share the same implementation for every new view.

| MCP family | Typical use |
| --- | --- |
| `keel_fleet_*` | Inspect capacity, explain a pending Pod or manage a node. |
| `keel_topology_*` | Trace network paths and storage, expand a PVC, take a snapshot or restore it. |
| `keel_access_*` | Check permissions, inspect rules and resolve bindings. |
| `keel_objects_*` | Inspect scaling and jobs, manage schedules, read or edit keys and custom fields. |
| `keel_telemetry_*` | Discover sources, inspect samples, run queries, investigate an incident and manage silences. |
| `keel_monitor_*` | List optional components, preview an installation and install the reviewed chart. |
| `keel_pipeline_*` | Preview, install, inspect progress and verify the full monitoring pipeline. |

For the complete stack, `keel_pipeline_preview` returns the plan and confirmation. `keel_pipeline_install` takes the same parameters plus that confirmation. Poll `keel_pipeline_status` with its operation ID in the same MCP session. Progress is held in the worker or server process that started the job and expires 30 minutes after completion. `keel_pipeline_verify` reads installed state independently from the cluster.

For example, an agent can call `keel_selection`, then `keel_telemetry_investigate` with the selected context, namespace, kind, name and UID. For setup, `keel_monitor_catalog` lists charts. `keel_monitor_preview` returns the plan and a confirmation value tied to its inputs. `keel_monitor_install` requires the same inputs and confirmation. The token checks consistency. An agent with tool access can obtain and use it directly. Orca controls which agents have access. General Helm operations and repository changes are also available through MCP. Port forwards started over MCP last for that server session and are separate from panel forwards.

## Access and data

Keel is a trusted worker running as your OS user. It asks Orca for plugin storage, workspace reads, workspace actions for the editor tab and agent launches. Kubernetes authorization is enforced by the cluster. The plugin can perform real writes, including applying manifests and removing resources. The worker keeps navigation settings in Orca's plugin storage and runs local processes for Helm, configured credential helpers and bot handoffs. Logs and sample history are held in memory. Keel has no hosted backend, user analytics or account. Optional monitoring systems store the data sent to them according to their own settings.

Agent drafts exclude raw Secret evidence and kubeconfig file contents. An agent with MCP access can read Secrets directly if its kubeconfig permits that. Logs, diffs, other manifests and paths can still reveal private information. Check the final text before sending. For both bots and workspace agents, the local CLI receives the prompt as an argument. It may be visible to other processes with access to the local process list during the call. Orca and the chosen provider may retain messages and automation history.

## Troubleshooting a slow panel

Run `orca plugin logs eldridgeh.keel` on macOS or `orca-ide plugin logs eldridgeh.keel` on Linux for recent worker messages. Keel reports the operation name, elapsed threshold and number of active panel requests when a request takes over 10 seconds (25 seconds for a watch). These warnings are limited to one per 30 seconds and omit request arguments and response bodies. A warning means an operation is still pending, which can be normal for Helm or other long operations.

Each open panel limits ordinary transfers to six at a time and allows two concurrent watch reads separately. Agent handoffs bypass both queues. Keel batches permission requests while checking each action individually. Deployment status updates with an unchanged selector reuse the current Pod watch and related lists.

Hiding a retained panel pauses resource watches, recurring Events and log reads, overview samples, permission refreshes and setup status polling. Returning resumes them. Active port forwards, shell sessions and submitted installation jobs can keep running. Closing a frame cancels pending watch reads when Orca signals cancellation.

## Develop

Contributors can rebuild with Node.js 24. The browser check uses an existing Chromium executable. Tests use loopback API and WebSocket fixtures, local MCP stdio and fake agent destinations. The optional Helm archive test runs when `KEEL_TEST_HELM_ARCHIVE` points to the official archive for this host. For offline chart rendering, set `KEEL_HELM_PATH` to the Helm executable and `KEEL_TEST_PIPELINE_CHARTS` to the directory of pinned archives. `KEEL_COLLECTOR_BIN` can point to the directory containing `vmagent-prod`, `vmalert-prod` and `otelcol-contrib` for native configuration checks.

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

GitHub Actions releases plugin changes on `main`. It builds and tests Keel, increments the patch unless the manifest already specifies a higher stable version, and publishes the version tag and updated catalog together. The catalog keeps the latest 32 releases. Documentation, tests and release tooling alone do not trigger a version bump. Private catalog updates follow Orca’s waiting period and may require approval for new permissions.


The community directory indexes a public repository with the `orca-plugin` topic and a version tag matching the manifest. See [Orca's listing requirements](https://orca.dev/plugins/add) and [Keel's listing status](https://orca.dev/plugins/eldridgeh/keel).

[Apache License 2.0](LICENSE)
