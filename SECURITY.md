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
- The package has no runtime dependencies, so there is no transitive runtime supply chain to audit.

## Supply-chain and release protections

- **Trusted publishing.** Releases are published from GitHub Actions via npm trusted publishing (OIDC, no long-lived npm token) with cryptographic provenance, using a verified tarball whose SHA-512 digest is checked before publish.
- **Pinned workflows.** Every GitHub Actions step is pinned to a full commit SHA, uses least-privilege job permissions (`permissions: {}` at workflow scope), disables git credential persistence (`persist-credentials: false`), and installs development tooling with `npm ci --ignore-scripts`.
- **Automated security checks.** Workflows and Dependabot configuration are audited by `zizmor` and CodeQL (`actions`); source and scripts are scanned by CodeQL (`javascript-typescript` with `security-extended`); pull requests run dependency review and neutrality checks; a weekly workflow audits dependencies and verifies registry signatures.
- **Verifying a release.** After installing `evalctl`, verify registry signatures and provenance attestations with `npm audit signatures`, and compare the package integrity digest against the registry metadata with `npm view evalctl dist.integrity`.
