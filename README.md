# Keel for Kubernetes

Keel brings your Kubernetes workloads into Orca. Follow traffic from a Service to a failing Pod, compare the last two rollouts, and share the evidence with an agent without leaving your workspace.

**[Get started](https://github.com/eldridgeh/keel/wiki/Getting-Started)** · [Screenshot gallery](https://github.com/eldridgeh/keel/wiki/Gallery) · [All guides](https://github.com/eldridgeh/keel/wiki)

**[Why Orca shows “Full access”](https://github.com/eldridgeh/keel/wiki/Access-and-Permissions)** — Keel runs as your OS user to read your kubeconfig, connect to Kubernetes and run Helm. Start with read-only cluster credentials. Agent tools are optional.

[![Keel shows a failing checkout Pod alongside its workload map, resource usage and logs.](docs/checkout.png)](https://github.com/eldridgeh/keel/wiki/Gallery)

*The checkout incident uses synthetic data. Open Keel in the sidebar for a quick check or in a workspace tab for a wider view.*

## Experiences for Agents

> Why did checkout start restarting after the last rollout?

Compare the memory limit across revisions, check the previous container’s logs and line up restarts with the timeline. Pick the evidence you want to share, review the message and send it to an Orca agent. This workflow works without MCP.

For direct tool access, [set up MCP](https://github.com/eldridgeh/keel/wiki/Agents-and-MCP) with a dedicated, least-privilege kubeconfig. Keel MCP follows the context selected in the panel. After switching contexts, read `keel_selection` again before acting. **On v1.3.3 and earlier**, agents can use any context in the loaded files.

[Access and permissions](https://github.com/eldridgeh/keel/wiki/Access-and-Permissions) · [Monitoring](https://github.com/eldridgeh/keel/wiki/Monitoring) · [Development and checks](https://github.com/eldridgeh/keel/wiki/Development) · [Apache 2.0](LICENSE) · [Third-party notices](THIRD_PARTY.md)

[Contribute](CONTRIBUTING.md) · [Report a security concern](SECURITY.md)

## Made by BARK & AMANDA

<p align="center"><a href="https://www.youtube.com/@barknamanda"><img src="docs/brand/bark-and-amanda-revolution.png" alt="Janey in a cap with a ship’s helm badge. The revolution will be autonomously orchestrated." width="300"></a></p>

<p align="center"><a href="https://www.youtube.com/@barknamanda"><strong>BARK &amp; AMANDA</strong></a> on YouTube · Experiences for Agents</p>
