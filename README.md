# evalctl

A command-line client for authoring evaluation scenarios, managing screen captures, and running evaluations against a compatible server. It uses Node.js built-ins with zero runtime dependencies. Sign in directly with your email and password and work through the server's REST API without opening a browser.

## Requirements

- Node.js 22 or newer
- An evaluation server and an account with access to it

## Quickstart

Run on demand with `npx evalctl`, or install the command globally.

```sh
npm i -g evalctl
evalctl login --server https://eval.example.com --email qa@example.com
evalctl list
evalctl run alpha --lane text --dry-run
```

The login command prompts for the password and saves the resulting API token. For scripts, pass `--password-stdin` and provide the password on standard input.

```sh
evalctl new beta --twin "Example Agent" --title "Acme Docs"
evalctl validate beta.yaml
evalctl push beta.yaml --create
evalctl pull beta
evalctl run text:beta --yes --wait
```

## Command reference

Run `evalctl <command> --help` for the full option list.

### Authentication and server information

| Command | What it does |
| --- | --- |
| `login [--email EMAIL] [--password-stdin]` | Create and save an API token. The scope defaults to `read_write`; pass `--scope read` for read-only access. Set a label and expiry with `--label`, `--ttl-hours` or `--ttl-s`, and `--idle-s`. |
| `logout [--local]` | Revoke the current token and clear the saved login. Pass `--local` to clear the local login without contacting the server. |
| `whoami` | Show the active identity, scope, and permissions. |
| `doctor` | Check Node.js, config file permissions, server health, and authentication. |
| `twins` | List server-provided twins, families, lanes, and voices. |
| `tokens list` | List the account's active tokens. |
| `tokens revoke <token-id>` | Revoke one token by ID. |
| `tokens revoke-all [--yes]` | Revoke all tokens for the account. |
| `self-update [--check]` | Check the npm registry for a newer stable release and install it for writable global installs, or inspect availability without modifying state with `--check`. |
| `skill sync [--dir PATH]` | Sync the bundled `SKILL.md` into existing global coding-agent skill directories. Repeat `--dir PATH` to target specific directories instead of auto-detection; supports `--dry-run` and `--json`. |

### Scenarios and revisions

| Command | What it does |
| --- | --- |
| `list [--origin ORIGIN] [--status STATUS] [-q TEXT]` | List scenarios. Use `--twin`, `--family`, and `--tag` for additional filters. |
| `show <id> [--yaml]` | Show scenario details and canonical YAML. Use `--yaml` for YAML alone. |
| `new <id> [--template NAME] [--twin TWIN]` | Create local YAML using a template and default twin from the server. Use `--title` to set the title and `--out` to set the output path. Add `--force` to overwrite an existing file. |
| `pull <id> [--dir DIR] [--out PATH]` | Download YAML and its referenced captures. Save the revision in local state for later updates. |
| `validate <file> [--id ID] [--ack CODE]` | Check YAML and see any warnings that require acknowledgement before saving. |
| `push <file> [--create \| --id ID] [--if-match ETAG]` | Save YAML and record the server's revision. Use `--create` for a new scenario (cannot be combined with `--id` or `--if-match`). |
| `fork <git-id> <new-id> [--file PATH]` | Create an editable copy of a Git-managed scenario. Use `--file` for override YAML and `--no-pull` to skip downloading the copy. |
| `history <id>` | List server-side revisions and their change summaries. |
| `diff <id> [--from REV] [--to REV] [--local FILE]` | Compare two server revisions or compare local YAML with the server. With `--local`, pass at most one of `--from` and `--to` (the other side is the file) to pick the server revision: `current` or a positive whole number, default `current`. |
| `rollback <id> <rev> [--yes]` | Add a revision from a previous snapshot. |
| `archive <id> [--yes]` | Archive a scenario. |
| `restore <id> [--yes]` | Restore an archived scenario. |
| `export [--origin ORIGIN] [--status STATUS] [--ids IDS] [-o PATH]` | Export canonical YAML to standard output (`-o -`) or a file. The defaults are `--origin server` and `--status active`. |

Origin filters accept `git`, `server`, and `all`. Scenario status filters accept `active`, `archived`, and `all`. Relative `--out` paths for `pull` and `fork` resolve inside `--dir` (default: the current directory). Captures go in the `screens/` directory beside the YAML. The words `all`, `concurrent`, `meta`, `export` and `validate` are reserved and cannot be scenario IDs.

`push` refuses to overwrite a scenario that the server manages from Git unless you pass `--if-match` explicitly; use `fork` to get an editable copy. When updating a file tracked in `.evalctl-state.json`, `push` refuses if the file's YAML `id:` was changed to another scenario unless you pass `--id` or `--create`, and leaves the local file untouched on revision conflicts. `validate` judges a file against the scenario named by `--id` or recorded for that file name by `pull` on the same server, never against an `id:` typed inside the file.

Use `--ack CODE` with `validate`, `push`, `fork`, `rollback`, and `restore`. Repeat it or pass a comma-separated list. The `--summary` option records a change summary on server revisions. Edits use an explicit `--if-match` ETag or the one stored by `pull` or a previous successful `push`. Pull after a rollback or restore to sync local YAML with the server.

### Screens

| Command | What it does |
| --- | --- |
| `screen list` | List captures with their sizes, checksums, and active scenario references. |
| `screen show <name>` | Show one capture and its text. |
| `screen upload [--name NAME] <file>` | Upload a UTF-8 `.txt` capture or replace its contents. |
| `screen delete [--yes] <name>` | Delete an unused server capture. |

### Evaluation runs

| Command | What it does |
| --- | --- |
| `run [<id\|key>...] [--lane LANE] [--group IDS] [--wait]` | Preview and launch an evaluation. Add selections with `--id`, run several scenarios at once as one test with `--group ID,ID` (repeatable; `--group default` uses the server's default group; an empty list is an error and a duplicate is sent as typed, for the server to refuse), or enable supported screen sharing with `--hub`. |
| `run --file PATH \| --text YAML [--screen PATH] [--ack CODE]` | Run a test sent with the request instead of one from the catalogue. Both options are repeatable and may be mixed, and `-` reads one document from standard input. |
| `runs [--lane LANE] [--status STATUS] [-q TEXT]` | List runs. `--lane` accepts `voice`, `text` and `all`; `--status` accepts `passed`, `failed`, `incomplete` and `all`. Page through results with `--limit` (positive integer, default 20) and `--offset` (non-negative integer). |
| `status <request-id\|run-id>` | Inspect an evaluation request or an individual run and its cases. |

#### Tests sent with the run

A server that allows it runs a test that travels with the request. It is checked by the same rules a stored scenario is, the server gives it an ID in the `adhoc-` namespace, and nothing of it is written to the catalogue: use it to try an idea out, and `push` for a test the team keeps.

```sh
evalctl run --file ./idea.yaml --lane text --dry-run     # preview; the IDs are in preview.inline.ids
evalctl run --file ./idea.yaml --lane text --yes --wait  # launch and follow it
cat idea.yaml | evalctl run --file - --lane text --yes   # '-' reads standard input, once per command
evalctl run --text "$(cat idea.yaml)" --screen ./flow.txt --ack check-title --yes
```

The files are sent first in the order given, then the `--text` documents. A sent test never travels with scenario IDs or `--group`, and `--screen` and `--ack` are refused without one. A capture is sent under its file name, which must look like `invoice-view.txt`; the server prefers its own Git capture of that name. At most five tests of 64 KiB each, ten captures, and 192 KiB for the whole request. A server that was not switched on for this answers `503 adhoc_disabled` (exit 1), and an account that may not author there gets `403 edit_not_granted` (exit 3); `whoami` and `doctor` show what the server says about the account. Afterwards the run is an ordinary one: `runs` lists it and `status` shows its cases under the `adhoc-` IDs.

Bare scenario IDs expand to the available lanes. Use `--lane` or a key such as `text:alpha` to pick one. Use `--yes` to confirm launch in scripts: without a terminal, a command that needs confirmation exits with code 1 and tells you to pass `--yes`. With `--wait`, set positive finite seconds using `--poll-interval` (default 5) and `--timeout` (default 7200). Polling retries up to 3 consecutive transient errors (408, 429, 5xx, or non-TLS network faults) honoring `Retry-After`, and preserves `request_id` (with an `evalctl status <id>` follow-up) on poll error, timeout, or Ctrl+C while the server continues the request.

### Global options

Global options work before or after a command or subcommand.

| Option | Meaning |
| --- | --- |
| `--server URL` | Set the server base URL. |
| `--config PATH` | Use a specific configuration file. |
| `--json` | Write JSON to standard output. Prompts and human diagnostics go to standard error. |
| `--dry-run` | Preview changes. Scenario validation and run previews still contact the server. |
| `-V`, `--version` | Print the CLI version. |
| `-h`, `--help` | Show help; `evalctl help [command]` shows the same. |

## Automatic updates

By default, `evalctl` checks the npm registry for a newer canonical stable release at most once every 60 minutes (configurable via `EVALCTL_UPDATE_INTERVAL_MINUTES`) before running eligible commands. When installed globally with a supported package manager (`npm`, `pnpm`, `yarn`, `bun`, or `volta` on the default registry) and the install directory is writable, `evalctl` installs the update with `--ignore-scripts` (where supported) and `npm_config_ignore_scripts=true`, verifies the updated entrypoint, and re-executes your original command on the new binary (setting `EVALCTL_SELF_UPDATE_REEXEC=1` to prevent loops, or continuing on the current version if re-execution fails). If the install directory is read-only or `EVALCTL_AUTO_UPDATE=notify` is set, it prints a notice to standard error at most once every 24 hours per version instead. Local checkouts, linked packages, and ephemeral runner caches (`npx`, `dlx`, `bunx`) are skipped automatically.

Run `evalctl self-update` to check and install manually, or `evalctl self-update --check` (or `--dry-run`) to inspect installed/latest versions, effective policy, install location, and registry without writing state or modifying files. Failed registry checks back off for 15 minutes, and failed auto-installs for a given version back off for 24 hours.

Automatic pre-command checks are skipped when:

- `EVALCTL_AUTO_UPDATE=off` or `NO_UPDATE_NOTIFIER` is set
- Running in CI (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `TF_BUILD`, `JENKINS_URL`, `CIRCLECI`) or tests (`NODE_ENV=test`, `VITEST`)
- `--dry-run`, `--version`, `--help`, or auth/update/skill commands (`login`, `logout`, `tokens revoke`, `tokens revoke-all`, `self-update`, `skill sync`) run

Update cache lives at `$XDG_CONFIG_HOME/evalctl/update-state.json` or `~/.config/evalctl/update-state.json` (`%APPDATA%\evalctl\update-state.json` on Windows), with sibling lock files (`update.lock`, `update.lock.reap`) in that directory, written with mode `0600` in a `0700` directory (`EVALCTL_CONFIG` does not relocate update state). Registry lookup uses `EVALCTL_NPM_REGISTRY`, then `registry=` in `$HOME/.npmrc`, defaulting to `https://registry.npmjs.org`.

## Configuration and security

By default, configuration lives at `$XDG_CONFIG_HOME/evalctl/config.json` or `~/.config/evalctl/config.json`. On Windows it uses `%APPDATA%\evalctl\config.json`. Config and state files are written atomically with mode `0600` on POSIX. Keep `.evalctl-state.json` in your project's `.gitignore`.

The client sends saved tokens only to the server origin that issued them and refuses HTTP redirects. Login, `doctor`, and authenticated requests warn when you use plain HTTP outside loopback because credentials would cross the network in cleartext. Output files are checked for symbolic links, and the config file and its folder must not be links. A token you set yourself in `EVALCTL_TOKEN` is sent to whichever server the command contacts, so set it only for a server you trust. Prefer `--scope read` for tokens used by automation that only reads. See [SECURITY.md](SECURITY.md) for vulnerability reporting.

### Environment variables

| Variable | Precedence |
| --- | --- |
| `EVALCTL_SERVER` | Used after `--server` and before the server saved at login. |
| `EVALCTL_TOKEN` | Used before any saved token, for whichever server is contacted. Set it for the server you intend to contact. |
| `EVALCTL_CONFIG` | Used after `--config` and before the default configuration path. |
| `EVALCTL_AUTO_UPDATE` | Controls automatic pre-command updates: `on` (default), `notify` (warn on standard error only), or `off` (disable automatic checks; manual `self-update` still runs). |
| `EVALCTL_UPDATE_INTERVAL_MINUTES` | Minutes between cached automatic update checks (default `60`; `0` checks every eligible command; invalid or negative values fall back to `60`). |
| `EVALCTL_NPM_REGISTRY` | Overrides the npm registry URL for update checks and installs (used before `$HOME/.npmrc` and `https://registry.npmjs.org`; requires HTTPS outside loopback). |
| `EVALCTL_SKILL_SYNC` | Controls automatic global skill sync on global installs, updates, and CLI runs: enabled by default; set to `off`, `0`, or `false` (also `no`, `never`, `disabled`) to disable automatic syncing (manual `evalctl skill sync` still runs). |
| `EVALCTL_DEBUG` | When set, an unexpected internal error also prints its stack trace to standard error, and skipped automatic checks or state-write errors log `[self-update]` or `[skill-sync]` traces to standard error. |

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success |
| 1 | Runtime or server failure, declined confirmation, or interrupted wait |
| 2 | Invalid arguments, input, or scenario validation |
| 3 | Authentication or authorization failure |
| 4 | Revision conflict, missing ETag, or another resource conflict |
| 5 | Evaluation failed or the wait timed out |

Server responses map to these codes by HTTP status: 401 and 403 give 3; 409 and 428 give 4; 400 and 422 give 2; every other failure, including 429 and 5xx, gives 1. A `429` with a short `Retry-After` is retried a few times first; a longer wait is reported at once with the number of seconds. A missing server address counts as an authentication problem (3), because nothing can be signed in without one. Under `--json`, CLI and HTTP errors emit `{ ok: false, error, message, exit_code }`, while structured-result commands (`doctor`, `self-update`, `skill sync`, validation 422 responses, and `run` preview/wait outcomes) emit their command-specific JSON documents alongside the non-zero exit code.

## Agent skill

An Agent Skills guide for automated coding agents using `evalctl` lives at [skills/evalctl/SKILL.md](skills/evalctl/SKILL.md) and ships inside the published npm package.

For global installations, `evalctl` automatically syncs the bundled `skills/evalctl/SKILL.md` on install (`postinstall`), after automatic or manual `self-update`, and on cached global CLI runs (storing cache state in `skill-sync-state.json` beside `update-state.json`) into the global skill directories of already-installed coding agents on Linux, macOS, WSL (`$HOME` only), and Windows. Syncing writes into an agent's global skill directory only when that agent's global configuration root already exists (never creating folders for uninstalled tools), preserves existing per-skill symbolic links, skips automatically in CI, tests, `sudo` root sessions, local checkouts, and ephemeral runner caches (`npx`, `dlx`, `bunx`) — with cached runtime sync also skipping `--dry-run`, `self-update`, and `skill sync` — and never fails an install or update.

Preview or run synchronization manually, or disable automatic syncing:

```sh
evalctl skill sync --dry-run
evalctl skill sync
evalctl skill sync --dir PATH
EVALCTL_SKILL_SYNC=off npm i -g evalctl
```

You can also install the skill directly with:

```sh
npx skills add dongitran/evalctl
```

## Development

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm test
npm run test:ci
npm run verify:package
npm run neutrality -- --structural-only
npm run neutrality -- --structural-only --tarball
```

See [CONTRIBUTING.md](CONTRIBUTING.md) for contribution and neutrality checks.

## License

[MIT](LICENSE).
