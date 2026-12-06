# Security policy

## Supported versions

Only the latest release on [npm](https://www.npmjs.com/package/evalctl) receives security fixes.

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](https://github.com/dongitran/evalctl/security/advisories/new) for this
repository. Do not open a public issue for a vulnerability, and do not include real credentials, tokens or server
addresses in a report; a description, affected version, and a minimal reproduction against a local server are enough.

You can expect an acknowledgement within a few days. Confirmed vulnerabilities are fixed in a new patch release and
published as a GitHub security advisory once a fixed version is available, crediting you unless you prefer otherwise.

## Scope

In scope: how evalctl handles credentials and tokens, the files it writes (config and state), what it sends over
the network, its published package contents, and its CI/release workflows.

## Design notes

- Passwords are read from a hidden prompt or stdin and are never written to disk, logged or put on a command line.
- API tokens are stored with mode `0600` in a `0700` directory. A saved token is bound to the server origin that issued it and is only sent there; a `--server` override never receives it.
- A token supplied in `EVALCTL_TOKEN` is the person's explicit choice for the run, so it is sent to whichever server the command contacts and is not bound to an origin. Set it only for a server you trust, and prefer a `read` scope token for automation that does not write.
- The config file and its folder are refused when they are symbolic links, and the config is opened without following links.
- Output files are written without following symbolic links, and a path that climbs out of its folder with `..` is refused.
- Redirects are never followed, requests have a timeout, and responses have a size cap.
- Auto-update registry checks (default `https://registry.npmjs.org`, overridden only via `EVALCTL_NPM_REGISTRY` or `$HOME/.npmrc` `registry=`; `npm_config_registry` is ignored) require HTTPS outside loopback, reject embedded credentials, queries, fragments, and control characters, refuse HTTP redirects, enforce timeouts and byte caps (64 KiB for `dist-tags` and `$HOME/.npmrc`, 1 MiB for packument fallback), and send no auth credentials.
- Automatic and manual `self-update` installs accept only canonical `major.minor.patch` versions, invoke package managers directly without a shell, pass `--ignore-scripts` (where supported) and force `npm_config_ignore_scripts=true`, scrub `EVALCTL_*` variables, `NODE_OPTIONS`, `npm_config_registry`, `npm_config_offline`, `npm_config_prefer_offline`, `npm_config_onload_script`, and `npm_config_script_shell` case-insensitively from the installer environment, and verify the updated manifest and regular-file entrypoint before re-executing (`EVALCTL_SELF_UPDATE_REEXEC=1`); set `EVALCTL_AUTO_UPDATE=off` (or `NO_UPDATE_NOTIFIER=1`) to disable automatic checks.
- Auto-update state (`update-state.json`) and lock files (`update.lock`, `update.lock.reap`) live in a private `0700` directory (`$XDG_CONFIG_HOME/evalctl` or `~/.config/evalctl` on POSIX, `%APPDATA%\evalctl` on Windows) with mode `0600` files opened without following symbolic links after refusing symbolic links on the directory, its parent, or its nearest existing ancestor; automatic network checks are skipped when that directory is read-only or symlinked.
- Automatic global agent skill synchronization runs through `bin/postinstall.mjs`, a bounded, zero-network, zero-subprocess Node `>=22` shim that exits `0` silently before build (`dist/` absent), in CI or tests, under `sudo` root, on local or ephemeral (`npx`, `dlx`, `bunx`) installs, or when `EVALCTL_SKILL_SYNC=off` is set (`scripts/verify-package.mjs` forbids `preinstall`/`install` and allows only this exact `postinstall` command). Skill syncing writes only bundled `skills/evalctl/SKILL.md` (`<= 256 KiB`, `O_NOFOLLOW`, validated frontmatter) atomically (`0644` file, `0755` directory) exclusively inside already-existing global agent roots by default (or caller-specified `--dir PATH` targets that reject `..` and control characters and require an existing directory or parent) — never creating missing tool directories, never probing cross-OS WSL `/mnt/*` mounts, refusing symlink escapes outside `$HOME` or canonical environment roots, and always refusing symbolic links on leaf `evalctl/` and `SKILL.md` paths. Its per-user sync cache (`skill-sync-state.json`) lives beside `update-state.json` with mode `0600` in the `0700` state directory.
- The package has no runtime dependencies, so there is no transitive runtime supply chain to audit.

## Supply-chain and release protections

- **Trusted publishing.** Releases are published from GitHub Actions via npm trusted publishing (OIDC, no long-lived npm token) with cryptographic provenance, using a verified tarball whose SHA-512 digest is checked before publish.
- **Pinned workflows.** Every GitHub Actions step is pinned to a full commit SHA, uses least-privilege job permissions (`permissions: {}` at workflow scope), disables git credential persistence (`persist-credentials: false`), and installs development tooling with `npm ci --ignore-scripts`.
- **Automated security checks.** Workflows and Dependabot configuration are audited by `zizmor` and CodeQL (`actions`); source and scripts are scanned by CodeQL (`javascript-typescript` with `security-extended`); pull requests run dependency review and neutrality checks; a weekly workflow audits dependencies and verifies registry signatures.
- **Verifying a release.** After installing `evalctl`, verify registry signatures and provenance attestations with `npm audit signatures`, and compare the package integrity digest against the registry metadata with `npm view evalctl dist.integrity`.
