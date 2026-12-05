# Security policy

## Reporting a vulnerability

Please report security problems privately through GitHub's
[private vulnerability reporting](https://github.com/dongitran/evalctl/security/advisories/new) for this
repository. Do not open a public issue for a vulnerability, and do not include real credentials, tokens or server
addresses in a report; a description and a minimal reproduction against a local server are enough.

You can expect an acknowledgement within a few days. Fixes are released as a new patch version and the advisory
is published once a fixed version is available.

## Scope

In scope: how evalctl handles credentials and tokens, the files it writes (config and state), what it sends over
the network, and its published package contents.

## Design notes

- Passwords are read from a hidden prompt or stdin and are never written to disk, logged or put on a command line.
- API tokens are stored with mode `0600` in a `0700` directory. A saved token is bound to the server origin that issued it and is only sent there; a `--server` override never receives it.
- A token supplied in `EVALCTL_TOKEN` is the person's explicit choice for the run, so it is sent to whichever server the command contacts and is not bound to an origin. Set it only for a server you trust, and prefer a `read` scope token for automation that does not write.
- The config file and its folder are refused when they are symbolic links, and the config is opened without following links.
- Output files are written without following symbolic links, and a path that climbs out of its folder with `..` is refused.
- Redirects are never followed, requests have a timeout, and responses have a size cap.
- The package has no runtime dependencies, so there is no transitive supply chain to audit.
