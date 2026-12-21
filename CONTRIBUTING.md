# Contributing to Keel

[Report a bug or suggest a feature](https://github.com/eldridgeh/keel/issues/new/choose). For a bug, include a small synthetic example, your Keel and Orca versions, and what you expected to see. For sensitive reports, follow [SECURITY.md](SECURITY.md).

## Making a change

1. Fork the repository and create a branch from the latest main. Read [AGENTS.md](AGENTS.md) and follow the [development guide](https://github.com/eldridgeh/keel/wiki/Development) for Node, Chromium and optional Helm fixtures.
2. Use local fixtures. Keep private clusters, kubeconfigs, account data and agent conversations out of tests and screenshots.
3. Run the affected tests first. Run `npm run build` before testing bundled code. Include changed generated files from `runtime/`, `panel.html` and `workspace.html` with their sources.
4. Run `npm test` and the relevant browser checks. For panel changes verify the narrow sidebar and wide workspace. Report any skipped checks.
5. Open a focused pull request with the user impact, reproduction and verification. Call out changes to permissions, external requests and installation behavior.

The repository owner reviews and squash-merges contributions. Choose a PR title that describes the change clearly in the commit history.

The release workflow manages patch versions, tags and catalog history. Leave those to the release process. Use synthetic data for any screenshots added to the wiki.

## Reproducing the installed package

Starting with compact releases, the version tag contains only the files Orca installs. The tag’s parent is the complete source commit for that build. Use `git show vX.Y.Z^:build.mjs` to inspect its build script. Earlier tags through v1.3.4 contain the full source tree.

After building and committing your changes, run the packaging check in a clean checkout with Orca on PATH. Replace `orca` with `orca-ide` on Linux.

```sh
node --input-type=module -e "import { packageRelease } from './scripts/package.mjs'; packageRelease('orca')"
```

This creates a temporary detached worktree and validates a local package commit. It does not push, tag or install anything. Keep the uncompressed total below 5,000,000 bytes. This is Keel’s size budget. The release includes the bundled runtime, both self-contained HTML entries, the manifest, its images and license notices. Keep older catalog images on main while published entries reference them.
