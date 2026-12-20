# Keel for Kubernetes

Follow a request from Service to Pod, see why a rollout stalled, and bring the evidence into an Orca conversation. Keel runs on your Orca host and uses the Kubernetes access you already have.

![A Deployment with one failing Pod, a workload map, usage samples and recent logs](assets/cover.png)

The screenshots show the bundled panel with synthetic data from the browser tests. The installed plugin connects to your own clusters.

## Install

In Orca, install from Git and use `git@github.com:eldridgeh/keel.git`. Or run the following on macOS with Git access to the repository.

```sh
orca plugin install git@github.com:eldridgeh/keel.git
```

On Linux, use `orca-ide` for the CLI name. Orca shows the requested access and the approval command for that exact build. Open **Keel** in the sidebar. The panel is prebuilt. No npm install is needed for the panel.

| Feature | On the host running Orca |
| --- | --- |
| Panel | Orca 1.4.315 or newer, with `kubectl` available on the worker PATH |
| Authentication | A trusted kubeconfig, reachable API server and any required credential helpers |
| CPU and memory | The Kubernetes Metrics API, commonly provided by metrics-server |
| Helm | Helm 3 on PATH |
| Local bots | The Orca CLI, an active local bot and Automations |
| Workspace handoff | An Orca workspace with the selected agent CLI installed on its host |
| MCP | Node.js and npx on the agent host, with access to the referenced kubeconfig context |

## Connect a cluster

Use **Cluster tools → Kubeconfig**. Leave the path blank for kubectl's default, usually `~/.kube/config`. A host path can point to one file or a path list separated by colons on macOS and Linux or semicolons on Windows. Keel supplies the context and namespace per operation. It leaves your current context alone.

**Import a copy** accepts pasted YAML and saves a separate file under `~/.kube/keel/` on the Orca host. On POSIX systems the file is created with mode 0600. The import stays there until you remove that file. Use embedded certificates or absolute paths. Credentials, helpers and network routes must work on that host, including inside a VM. Orca filters the worker environment, so interactive shell exports such as cloud credentials may be absent. Only use trusted configurations because they can execute credential helpers.

## Investigate and act

- **Browse** by context, namespace or resource kind, including discovered custom resources. Filter with `/` or `Cmd/Ctrl+K`. Use **Needs attention** for unhealthy or pending objects. The arrow or `Alt+Left` returns to the previous selection.
- **Overview** connects selectors to Pods. Open the Service to see EndpointSlice readiness and ports. Choose a Pod to see container status, restarts, resource limits and recent logs. Metrics accumulate while viewed. The 15-minute, one-hour and six-hour windows cover samples observed in this panel session.
- **Logs** can follow a workload, select a container, fetch previous logs, filter levels, search, inspect JSON, copy or save. Event inspection includes the workload and related Pods in its namespace. Desktop Orca supplies the save dialog.
- **YAML** shows the live manifest. Edit it or open **Apply a manifest** from cluster tools. Review the server diff before applying. **Revisions** compares retained Deployment ReplicaSet templates and can request a rollback. A command receipt does not establish rollout health.
- **Resource actions** include scale, restart, run a CronJob now, delete, execute a command, open an interactive Pod shell in a local POSIX workspace, and forward a TCP port. Forwards listen on the Orca host's loopback interface until stopped or the worker exits. When Orca runs in a VM, that listener belongs to the VM.
- **Helm** browses releases and history, reads values, installs, upgrades, rolls back and uninstalls releases. Manage chart repositories separately in the same dialog.

![Combined pod logs with severity and structured entries](assets/logs.png)

## Agents and MCP

**Ask agent** opens a draft. Choose a local bot or a workspace agent. Add events, recent logs or a revision diff where available. Actions on individual views can include that view's excerpt. **Preview handoff** gathers the requested evidence into an editable message. Copy it or choose **Send**. A bot receives a one-time automation scheduled about 30 seconds ahead with results in chat. A workspace agent starts in a new terminal.

![Agent handoff with selectable evidence](assets/handoff.png)

Keel also contributes **keel-kubernetes** under **Settings → MCP servers → From plugins**. Choose the agents and workspaces that should have Kubernetes tools. Orca launches the upstream [Kubernetes MCP Server](https://github.com/containers/kubernetes-mcp-server) with `npx -y kubernetes-mcp-server@0.2.0`. First use can download the package. MCP can read and change resources using its own Kubernetes credentials, independently of sending a message.

The host running the MCP server must have the same context available in its own kubeconfig. Changing the panel's context or importing a file does not rewrite the MCP process environment. The handoff names the context, namespace, resource, UID and config path. An agent with shell access on the same host can use that path explicitly. Agents receive the reviewed text and Kubernetes tools. They do not see the panel's pixels or automatically follow your selection.

## Access and data

Keel is a trusted worker running as your OS user. It asks Orca for plugin storage, workspace reads, terminal operations and agent launches. Kubernetes authorization is enforced by the cluster. The plugin can perform real writes, including applying manifests and removing resources. The worker runs local commands and keeps navigation settings, including the config path, in Orca's plugin storage. Logs and sample history are held in memory. There is no Keel backend, telemetry or account.

Agent drafts exclude raw Secret evidence and kubeconfig file contents. Logs, diffs, other manifests and paths can still reveal private information. Check the final text before sending. The local bot CLI receives the prompt as an argument. Orca and the chosen provider may retain messages and automation history.

## Develop

Use Node.js 22 or later. The browser check uses an existing Chromium executable. The kubectl integration test uses an ephemeral loopback API and skips if the binary is absent. Tests use synthetic data and fake agent destinations.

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

The worker entry is [main.mjs](main.mjs). The [panel source](ui/) builds into one HTML file for desktop and browser clients. See [AGENTS.md](AGENTS.md) for interaction conventions and [THIRD_PARTY.md](THIRD_PARTY.md) for notices.

## Publishing

The community directory indexes a public repository with the `orca-plugin` topic and a version tag matching the manifest. This version corresponds to `v1.0.0`. See [Orca's listing requirements](https://orca.dev/plugins/add) and [Keel's listing status](https://orca.dev/plugins/eldridgeh/keel).

[Apache License 2.0](LICENSE)
