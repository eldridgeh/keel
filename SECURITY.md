# Reporting a security concern

Use [Report a vulnerability](https://github.com/eldridgeh/keel/security/advisories/new) when available. If the form is unavailable, contact the repository owner privately through an established channel. If you need a channel, open an issue titled **Private contact requested** with only a request for a private conversation. Keep all technical details private.

Include your Keel and Orca versions, operating system, installation method, expected access and observed behavior. Use a synthetic reproduction if possible. Never include kubeconfigs, credentials, cluster addresses, raw logs, customer data or unredacted screenshots.

## Reducing exposure

Keel runs as a trusted worker on your Orca host. Only use trusted kubeconfigs. They can launch local credential helpers. Use a dedicated least-privilege identity and limit the agents that have MCP access. Reviewing a message in Ask agent does not restrict direct MCP operations.

In v1.3.3 and earlier, MCP could target other contexts in the same files. Remove privileged contexts from files available to those versions or disable MCP. After updating, restart existing MCP sessions and verify the selected context before using tools.

See [Access and permissions](https://github.com/eldridgeh/keel/wiki/Access-and-Permissions) for data handling and [Agents and MCP](https://github.com/eldridgeh/keel/wiki/Agents-and-MCP) for setup.
