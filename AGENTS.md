# Working on Keel

Keel is a Kubernetes panel inside an IDE. The developer should be able to go from a failing workload to a concrete explanation and return to the same place with one click.

## Interaction design

- Keep the current object, cluster, and namespace visible. Preserve selected pods, search, tab, and scroll position when drilling into a related resource and returning.
- Use a dialog for a short task or decision. Give every deeper view a clear way back. Escape should return to a useful state. Return focus to the control that opened the dialog.
- Keep controls, headings, and the resource list still. Errors and confirmations belong in overlays. Never push other content down to announce a status. Keep drafts when a request fails.
- Use quick, restrained easing. Give controls press, hover, and focus states. Respect reduced motion. Preserve keyboard paths and readable contrast in both themes.
- Start with the narrow Orca sidebar. Make the wide layout useful for comparisons. Avoid horizontal page scrolling. Reserve space for changing data.
- Represent what Kubernetes reports. Make stale, missing, and partial data obvious. Never invent history, readiness, or successful actions.

## Code

The root is the installable plugin. The panel runs in an isolated frame. Route operations through `ui/bridge.js` and `main.mjs`. Bundle all JavaScript dependencies. Use the official asynchronous Kubernetes client, streaming HTTP and WebSockets. Keep the panel responsive during slow operations. Never require a kubectl installation. Scope every operation to its intended context and namespace without changing the user's active kubeconfig. Prefer native Kubernetes and Helm behavior.

The agent message is a reviewable snapshot. Keep kubeconfig contents and Secret payloads out of it. Do not send on preview. Keep test data in `test/`.

Change sources, run `npm run build` and commit updated `panel.html`, `workspace.html` and `runtime/` together. Use the focused checks in [Development](https://github.com/eldridgeh/keel/wiki/Development). Keep credentials, node_modules, browser binaries and build archives outside the release tree.

## Releases

Plugin changes merged into main publish automatically. Leave the manifest version alone for patches. For a minor or major release, set a higher stable version in orca-plugin.json. The release workflow synchronizes package and MCP versions, rebuilds, tests, tags the plugin commit and updates orca-catalog.json. Do not hand-edit release history or move existing tags.
