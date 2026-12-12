---
name: evalctl
description: Use when authenticating, running diagnostics, authoring, validating, diffing, or exporting evaluation scenario YAML files, managing screen captures, launching or monitoring evaluation runs, troubleshooting ETag or validation conflicts, managing API tokens, checking/applying evalctl CLI updates, or syncing the bundled evalctl skill.
---

# evalctl

Zero-dependency Node.js (>=22) CLI for authoring evaluation scenarios, managing screen captures, and running evaluations against a compatible evaluation server over REST.

## Core Operating Rules

1. **Prefer `--json` and branch on the process exit code first.** `--json` writes structured JSON to stdout while prompts, warnings, and diagnostics go to stderr. Never assume `json.ok` alone determines success (see JSON Output Contracts below).
2. **Pass `--yes` (`-y`) in non-interactive shells.** Commands requiring confirmation (`run`, `rollback`, `archive`, `restore`, `screen delete`, `tokens revoke-all`) exit `1` (`error: "confirmation_required"`) when stdin is not a TTY and `--yes` is omitted.
3. **Inspect before mutating.** Run `doctor --json`, `whoami --json`, and `twins --json` first to verify connectivity, permissions (`meta.can_edit`, `meta.can_run`), and valid server vocabularies. Preview writes and launches with `--dry-run`.
4. **Never leak or hardcode secrets.** Never pass passwords on the command line (use `login --password-stdin`). Never print `EVALCTL_TOKEN`, config files (mode `0600`), or commit `.evalctl-state.json` (keep it in `.gitignore`). Use `--scope read` for read-only automation.
5. **Respect origin and transport boundaries.**
   - Server precedence: `--server URL` > `EVALCTL_SERVER` > saved login server.
   - Config precedence: `--config PATH` > `EVALCTL_CONFIG` > `$XDG_CONFIG_HOME/evalctl/config.json` (or `~/.config/evalctl/config.json`; `%APPDATA%\evalctl\config.json` on Windows).
   - Saved tokens are origin-bound (exact scheme, host, and port); overriding `--server` to another origin will not send the saved token. `EVALCTL_TOKEN` overrides the saved token for whichever server the command contacts.
   - HTTP redirects are refused. Plain `http://` outside loopback (`127.0.0.1`, `localhost`, `::1`) warns that credentials travel in cleartext.
   - Config files, config directories, and output targets must not be symbolic links, and relative output paths cannot escape their target directory via `..`.
6. **Global options work before or after any command or subcommand:** `--server URL`, `--config PATH`, `--json`, `--dry-run`, `-V`/`--version`, `-h`/`--help` (or `evalctl help [command]`). Run `evalctl <command> --help` for exhaustive flag details.
7. **Account for automatic CLI updates.** Writable global installs (`npm`, `pnpm`, `yarn`, `bun`, `volta` on default registry) check every 60 minutes (state in `$XDG_CONFIG_HOME/evalctl/update-state.json` or `~/.config/evalctl/update-state.json`, `%APPDATA%\evalctl\update-state.json` on Windows; unaffected by `EVALCTL_CONFIG`), install newer stable releases with `--ignore-scripts` (where supported; `npm_config_ignore_scripts=true` enforced), and re-exec once (`EVALCTL_SELF_UPDATE_REEXEC=1`); notices go to stderr so `--json` stdout stays pure.
   - Pre-command checks skip automatically on `CI`, `NO_UPDATE_NOTIFIER`, `NODE_ENV=test`, `--dry-run`, `--version`/`--help`, `login`/`logout`/`tokens revoke*`/`self-update`/`skill sync`, `local`/`npx` runs, or `EVALCTL_AUTO_UPDATE=off` (`notify` warns on stderr only).
   - Override interval with `EVALCTL_UPDATE_INTERVAL_MINUTES` (`0` checks every command) and registry with `EVALCTL_NPM_REGISTRY` (HTTPS outside loopback; precedence: env > `$HOME/.npmrc` > `https://registry.npmjs.org`; `npm_config_registry` is ignored).
   - Inspect status without mutating state via `evalctl self-update --check --json`, or update manually with `evalctl self-update --json` (failed checks back off 15m; failed installs back off 24h per version).
8. **Account for automatic global skill sync.** Global installs (`postinstall`), automatic or manual `self-update`, and cached global CLI runs automatically sync the bundled `skills/evalctl/SKILL.md` into existing global coding-agent skill directories (writing only when an agent's global configuration root already exists and preserving leaf symbolic links).
   - Automatic sync skips in CI, tests, `sudo` root sessions, `local`/`npx`/`dlx`/`bunx` runs, or when `EVALCTL_SKILL_SYNC=off` (`0`/`false`/`no`/`never`/`disabled`) is set; cached runtime runs also skip `--dry-run`, `self-update`, and `skill sync`, and store cache in `skill-sync-state.json` beside `update-state.json`. Manual `evalctl skill sync` (with optional repeatable `--dir PATH` and `--dry-run`) still runs.

## Preflight & Authentication

```sh
evalctl doctor --json   # Node, config perms, /healthz, auth, meta, protocol -> checks[]
evalctl whoami --json   # Identity + permissions -> me, meta.{place,can_edit,can_run,eligible_twins}
evalctl twins --json    # Exact server vocab -> eligible_twins, default_twin, families, lanes, voices/*_voices
```

Sign in non-interactively (password on stdin, never in argv; `--email` is required with `--password-stdin`):

```sh
printf '%s\n' "$EVAL_PASSWORD" | evalctl login \
  --server https://eval.example.com \
  --email qa@example.com \
  --password-stdin \
  --scope read_write \
  --label "ci-agent" \
  --ttl-hours 8 --json
```

- Pass `--scope read` for read-only tasks. Use `--ttl-hours N` OR `--ttl-s N` (mutually exclusive), plus optional `--idle-s N`. `login --json` omits the raw `token`.
- On `token_limit_reached`, list and revoke old tokens: `evalctl tokens list`, then `evalctl tokens revoke <token-id>` (or `evalctl tokens revoke-all --yes`).
- `logout` revokes the active token on the server (`--local` skips server revocation). `logout`, `tokens revoke`, and `tokens revoke-all` only clear saved local config when `EVALCTL_TOKEN` is unset and the target server matches the saved login's origin.

## Command Quick Reference

| Area | Command | Key Flags / Notes |
| --- | --- | --- |
| **Auth & Info** | `login` | `--email`, `--password-stdin`, `--scope read\|read_write`, `--label`, `--ttl-hours\|--ttl-s`, `--idle-s` |
| | `logout` | `--local` (skip server revocation; no-op if `EVALCTL_TOKEN` is set or origin differs) |
| | `tokens list`, `tokens revoke <id>`, `tokens revoke-all` | `revoke <id\|current>` clears saved login when revoking current saved token; `revoke-all --yes` |
| | `whoami` / `doctor` / `twins` | Diagnostics, scope/permissions, and valid twins/families/lanes/voices |
| | `self-update [--check]` | Check registry for a newer stable release and install for global installs (`--check` / `--dry-run` inspect only) |
| | `skill sync [--dir PATH]` | Sync bundled `SKILL.md` into existing global coding-agent skill directories (repeatable `--dir PATH`; supports `--dry-run`) |
| **Scenarios** | `list` | `--origin git\|server\|all`, `--status active\|archived\|all`, `--twin`, `--family`, `--tag`, `-q/--search` |
| | `show <id>` | `--yaml` prints canonical YAML only (ignored under `--json`, where YAML is in `yaml_text`) |
| | `new <id>` | `--template NAME`, `--twin TWIN`, `--title TEXT`, `--out PATH`, `--force` |
| | `pull <id>` | `--dir DIR` (default `.`), `--out PATH`; writes YAML, `screens/*`, and `.evalctl-state.json` |
| | `validate <file>` | `--id ID`, `--ack CODE`; binds to `--id` or server-origin sidecar entry (never YAML `id:`) |
| | `push <file>` | `--create` (new) or `--id ID` (override target); `--if-match ETAG`, `--ack CODE`, `--summary TEXT` |
| | `fork <git-id> <new-id>` | `--file PATH`, `--summary`, `--ack`, `--dir`, `--out`, `--no-pull` |
| | `history <id>` | Lists server revisions, timestamps, hashes, and summaries (fails on Git scenarios, exit `4`) |
| | `diff <id>` | `--from REV`, `--to REV`, `--local FILE` (`REV` is `current` or positive integer) |
| | `rollback <id> <rev>` | `--if-match`, `--ack`, `--summary`, `--yes` |
| | `archive <id>` / `restore <id>` | `--if-match`, `--summary`, `--yes` (`restore` also accepts `--ack`) |
| | `export` | `--origin` (default `server`), `--status` (default `active`), `--ids` (repeatable/CSV), `-o/--out PATH\|-` |
| **Screens** | `screen list`, `screen show <name>` | Inspect captures, sizes, SHA-256 checksums, and active scenario references (`used_by`) |
| | `screen upload [--name NAME] <file>` | Upload or update UTF-8 `.txt` screen capture |
| | `screen delete [--yes] <name>` | Delete an unused server screen capture |
| **Runs** | `run [<id\|key>...]` | `--id`, `--lane voice\|text`, `--group IDS\|default`, `--hub`, `--yes`, `--wait`, `--poll-interval`, `--timeout` |
| | `run --file PATH` / `run --text YAML` | Run tests sent with the request, never stored: repeatable, `-` reads stdin once, plus `--screen PATH`, `--ack CODE`, `--lane`; never with IDs or `--group` |
| | `runs` | `--lane voice\|text\|all`, `--status passed\|failed\|incomplete\|all`, `--limit` (>=1, default 20), `--offset` (>=0), `-q/--search` |
| | `status <request-id\|run-id>` | 32 lowercase hex chars (`^[0-9a-f]{32}$`) queries eval request; other IDs query run and cases |

## Core Workflows

### 1. Create a New Scenario

- Scenario IDs must match `^[a-z][a-z0-9-]{1,40}$` and cannot be reserved words (`all`, `concurrent`, `meta`, `export`, `validate`).
- Local scenario files are capped at 64 KiB; authoring JSON request payloads are capped at 192 KiB.
- Do not combine `--create` with `--id` or `--if-match`.

```sh
evalctl new beta --twin "Example Agent" --title "Acme Docs" --out beta.yaml
evalctl validate beta.yaml --json
evalctl push beta.yaml --create --dry-run --json
evalctl push beta.yaml --create --summary "Add initial Acme Docs scenario" --json
```

### 2. Edit an Existing Server Scenario

1. Pull first so `evalctl` downloads referenced captures into `screens/` and records revision, ETag, and hashes in `.evalctl-state.json`:
   ```sh
   evalctl pull beta
   ```
2. Edit `beta.yaml`, inspect the diff, and validate:
   ```sh
   evalctl diff beta --local beta.yaml
   evalctl validate beta.yaml --json
   ```
   - `validate` binds to `--id` or a sidecar entry with `origin: "server"` on the same server origin — never the `id:` typed inside the YAML.
3. Preview and push with a concise `--summary`:
   ```sh
   evalctl push beta.yaml --dry-run --json
   evalctl push beta.yaml --summary "Clarify expected escalation path" --json
   ```
   - **Tracked-file guard:** Editing `id:` inside a tracked file fails with exit `2` unless `--id <target>` or `--create` is passed.
   - **ETag safety:** Updates send `If-Match` from `--if-match` or the sidecar. On `409`/`428` conflict (exit `4`), the local file is untouched — reconcile with `diff --local` and `show --yaml`.
   - **Hash impact:** Check `hash_impact` (`voice_hash`, `text_hash`) because hash changes reset baseline comparisons.

### 3. Handle Validation Warnings (`--ack`)

Validation passes only when HTTP status is `200`, `ok === true`, and `can_save === true`. On `ok: true, can_save: false` (exit `2`), read `unacked_warnings[].code`:
- Fix real errors (`errors[]`) or unintended warnings in YAML first.
- Pass `--ack CODE` (repeatable or comma-separated) to `validate`, `push`, `fork`, `rollback`, `restore`, or `run` only for verified intentional warnings:
  ```sh
  evalctl push beta.yaml --ack check-title,check-reference --summary "Intentional title wording" --json
  ```
- On `run`, `--ack` applies to the tests sent with that request (`--file`/`--text`) and is refused without them.

### 4. Modify a Git-Managed Scenario

Scenarios with `origin: "git"` are read-only (`push`, `history`, remote `diff`, `archive`, `rollback`, and `restore` fail with exit `4`, `error: "git_read_only"`). Fork into an editable server scenario instead:

```sh
evalctl fork alpha alpha-draft --summary "Editable draft from alpha" --json
```

- `fork` downloads the fork and its screens locally unless `--no-pull` is passed (use `--file PATH` for override YAML).
- If `fork` exits with `error: "fork_pull_failed"`, the fork already exists on the server (`scenario` is in JSON) — run `evalctl pull alpha-draft` instead of retrying `fork`.

### 5. Revisions, Lifecycle & Export

```sh
evalctl history beta --json
evalctl diff beta --from 1 --to current
evalctl rollback beta 1 --dry-run --json
evalctl rollback beta 1 --yes --summary "Revert regression" --json
evalctl pull beta   # Re-pull after rollback or restore to resync local YAML and ETag
```

- `rollback`, `archive`, and `restore` support `--dry-run` (verifying Git-origin and active/archived state conflicts via `GET` even when a sidecar ETag or `--if-match` exists), `--if-match`, `--summary`, and `--yes` (`rollback`/`restore` also accept `--ack`).
- Export canonical YAML via `evalctl export --origin server --status active --ids alpha,beta -o bundle.yaml` (omit `-o` or pass `-o -` for stdout).

### 6. Manage Screen Captures

Screen names must match `^[a-z0-9][a-z0-9-]{0,63}\.txt$` (excluding Windows device names). Content must be non-empty UTF-8 text, `<= 60,000` characters, `<= 64 KiB`, with no disallowed control characters.

```sh
evalctl screen list --json
evalctl screen upload --name invoice-view.txt ./captures/raw.txt --json
# Upload referenced screens before pushing a scenario that lists them in reference.screens
evalctl screen delete --yes old-screen.txt --json
```

### 7. Preview, Launch & Monitor Evaluation Runs

1. Preview first (`--dry-run` calls `/api/eval-requests/preview` and exits `3` — or `1` for `writer_unavailable`/`bundle_dispatch_not_configured` — when `preview.can_run !== true`):
   ```sh
   evalctl run text:beta --dry-run --json
   ```
   - Bare IDs expand to every lane; narrow with `--lane text|voice` or qualified keys (`text:beta`, `voice:beta`), repeatable/CSV `--id`.
   - Use `--group id1,id2` (repeatable) for multi-caller group tests, or `--group default` for the server's default group. Add `--hub` for hub capture on voice screen tests.
2. Launch and wait:
   ```sh
   evalctl run text:beta --yes --wait --poll-interval 5 --timeout 1800 --json
   ```
   - `--poll-interval` (default `5`) and `--timeout` (default `7200`) require positive finite seconds.
   - Wait polling retries up to 3 consecutive transient errors (`408`, `429`, `5xx`, or non-TLS network faults) honoring `Retry-After` (capped at `max(30s, interval)`). Non-wait calls auto-retry `429` up to 2 times when `Retry-After <= 5s`.
   - **Never re-launch blindly after timeout, `SIGINT`, or poll error.** The request keeps running on the server. Read `request.id` (or `request_id` on timeout/interrupt/poll errors) and resume via `evalctl status <id> --json` or `evalctl runs --lane text --limit 10 --json`.

### 8. Run a Test Without Storing It

A server that allows it takes the test with the request itself: it is validated by the same rules a stored scenario is, given an ID of the `adhoc-` namespace, run, and never written to the catalogue. Use it to try an idea out; use `push` when the test is one the team keeps.

```sh
evalctl run --file ./idea.yaml --lane text --dry-run --json     # preview: `preview.inline.ids` are the IDs the server gave
evalctl run --file ./idea.yaml --lane text --yes --wait --json  # launch and wait
cat idea.yaml | evalctl run --file - --lane text --yes          # '-' reads standard input, at most once per command
evalctl run --text "$(cat idea.yaml)" --screen ./flow.txt --ack check-title --yes
```

- `--file` and `--text` are repeatable and may be mixed; the files are sent first, in the order given, then the texts. They never travel with scenario IDs or `--group` (exit `2`).
- `--screen PATH` sends a capture under its file name (`^[a-z0-9][a-z0-9-]{0,63}\.txt$`); a Git capture of that name wins over it on the server. Two captures of one name, or `--screen`/`--ack` without a sent test, exit `2`.
- Limits: 5 tests, 64 KiB each, 10 captures, 192 KiB for the whole request.
- `503 adhoc_disabled` (exit `1`) means the server was not switched on for this; `403 edit_not_granted` (exit `3`) means the account may not author here. `GET /api/scenarios/meta` answers `adhoc_runs` for the account asking.
- The run is an ordinary one afterwards: `evalctl runs --lane text` lists it and `evalctl status <request-id|run-id>` shows its cases, under the `adhoc-` IDs.

## Exit Codes & JSON Output Contracts (`--json`)

| Exit Code | Meaning | HTTP Status Mapping | Agent Action |
| --- | --- | --- | --- |
| `0` | Success | `2xx` | Proceed; parse stdout JSON |
| `1` | Runtime/server error, `confirmation_required`, declined prompt, interrupted `--wait`, or `run` blocked by `writer_unavailable`/`bundle_dispatch_not_configured` | `404`, `429`, `5xx`, `3xx` redirect, other | Inspect `error`; add `--yes` if non-TTY; check `request.id` via `status` if wait failed/interrupted |
| `2` | Invalid args/bounds, scenario/screen validation failure (`422` or unacked warnings), or `push --dry-run` 404 update target | `400`, `422` | Fix CLI flags/YAML errors or review `unacked_warnings` and pass `--ack` |
| `3` | Auth/authz failure, missing server URL, no readable channel in scope, or `can_run: false` permission block | `401`, `403` | Run `doctor --json` / `whoami --json`; re-login, adjust token scope, or check `--server` origin |
| `4` | Revision/ETag conflict, missing `If-Match`, `git_read_only`, state conflict (already active/archived), `screen_in_use`/`git_screen_collision`, or existing output file without `--force` | `409`, `428` | Reconcile ETag via `diff --local`; `fork` if Git-managed; check state or `used_by` |
| `5` | Evaluation settled non-passing (failed item, parts-only, or `competing_pipelines`) or `--wait` timed out | — | Branch on `timed_out === true` (`status <request_id>`) vs settled `result.items` / `result.parts` |

Always check the **process exit code first**, not `json.ok`: several commands (`pull`, `push`, `push --dry-run`, `fork`, `list`, `show`, `runs`, `status`, `screen *`, `rollback`/`archive`/`restore` live and `--dry-run`) omit top-level `ok`, while unacknowledged validation warnings return `ok: true, can_save: false` with exit `2`.

| Command | Key stdout JSON fields |
| --- | --- |
| `doctor` | `{ ok, checks: [{ name, ok, detail }] }` (exit `1`/`2`/`3` on failures; no `exit_code`) |
| `whoami` | `{ me: { auth, email, scope }, meta: { place, revision, can_edit, can_run, eligible_twins, ... } \| null, meta_error? }` |
| `twins` | `{ eligible_twins, default_twin, families, text_families, lanes, voices \| <prefix>_voices }` |
| `validate` / 422 mutation | `{ ok, can_save, errors: [{ code, field?, message, hint? }], warnings, unacked_warnings: [{ code, ... }] }` |
| `push --dry-run` | `{ dry_run: true, action: "create"\|"update", id, validation, hash_impact: { voice_hash?: { from, to }, text_hash?: { from, to }, notice? } }` |
| `push` (success) | `{ scenario: { id, current_rev, etag, ... }, sidecar, hash_impact }` |
| `run --dry-run` / blocked | Allowed (`0`): `{ ok: true, dry_run: true, can_run: true, preview }`; blocked (`3`/`1`): `{ ok: false, can_run: false, run_blocked, preview }` |
| `run` (launched / `--wait`) | No wait (`0`): `{ ok: true, preview, request }`; settled (`0`/`5`): `{ ok, preview, request, result }`; timeout (`5`) / `SIGINT` (`1`) / poll error (`1`/`3`): `{ ok: false, error, timed_out?\|interrupted?, request_id, message, preview, request, result, exit_code }`. Use `request.id` (always present once launched). |
| `status <id>` | Request: `{ id, revision, place, items: [{ key, state, verdict, ci, reason, report: { run } \| null }], parts, overlap? }`; run: `{ run: { id, lane, status, summary }, cases: [{ id, verdict, duration_s, title }] }` |
| `self-update [--check]` | `{ ok, package, installed, latest, update_available, check_only, dry_run?, policy, install: { kind, package_directory, prefix, writable, detail }, registry, registry_error?, check_error?, state_path, manual_command, outcome }` |
| `skill sync [--dir PATH]` | `{ ok, version, source_path, sha256?, dry_run, skipped_reason?, summary: { created, updated, unchanged, would_create, would_update, skipped, errors }, results: [{ skills_dir, agents, path, status, reason? }] }` (exit `0` when `ok`; `1` with this document on bundled skill error or `summary.errors > 0`; `2` with CLI error JSON on invalid `--dir`) |
| CLI / HTTP errors | `{ ok: false, error, message, exit_code, ...server_fields }` (set `EVALCTL_DEBUG=1` for internal stack traces and `[self-update]` / `[skill-sync]` traces on stderr) |

## Subtle Traps & Edge Cases

| Trap | Actual CLI Behavior | How to Handle |
| --- | --- | --- |
| `EVALCTL_TOKEN` + `logout` | `logout` revokes the env token without clearing saved config (`config_cleared: false`); `logout --local` is a no-op while `EVALCTL_TOKEN` is set or target server differs from saved origin. | Unset `EVALCTL_TOKEN` (e.g., `env -u EVALCTL_TOKEN evalctl logout --local`) to clear saved config. |
| Dry-run blind spots | `push --dry-run` skips `If-Match` checks (and exits `2` on `404`); `rollback`/`archive`/`restore --dry-run` check Git/state via `GET` only (not `<rev>`, stale `--if-match`, or `--ack`); `screen upload/delete --dry-run` are local-only. | Expect ETag (`4`), `screen_in_use`/`git_screen_collision` (`4`), or warning (`2`) checks on the real call. |
| Sidecar `dirname` vs `cwd` | `pull`/`fork` resolve relative `--out` inside `--dir` and write `screens/` + `.evalctl-state.json` beside the YAML. `push`/`validate` read sidecar from `dirname(<file>)`; `rollback`/`archive`/`restore` read/update sidecar in `cwd` (falling back to `GET`). Sidecars are origin-bound. | Run lifecycle commands from the pulled directory (or pass `--if-match`), and re-`pull` after `rollback`/`restore`. |
| `screen upload` filename | Omitting `--name` validates `basename(<file>)` against `^[a-z0-9][a-z0-9-]{0,63}\.txt$`. Overwriting a Git screen or deleting an in-use/Git screen exits `4`. | Pass `--name <valid>.txt` for arbitrary local files; check `screen list` `used_by` before deleting. |
| `run --lane` & `--group` | `--lane` filters bare IDs only (qualified `lane:id` keys stay intact). `--group` is not deduplicated client-side (duplicates go to server `422`), and `--group default` only expands defaults when sole value. | Use qualified keys or `--lane` for bare IDs; pass unique voice scenario IDs in `--group`. |
| `diff --local` & Git | With `--local`, `--from`/`--to` are mutually exclusive and both select the server rev; diff is always `server -> local`. `diff <git-id> --local` works against `current`, whereas remote `diff` and `history` fail on Git scenarios (`4`). | Read `+` as local additions and `-` as server lines regardless of `--from` vs `--to`. |
| Token scope & `login` | `tokens revoke <id>` and `revoke-all` require `read_write`; `logout` and `tokens revoke current` work on `read` tokens. `login --password-stdin` always requires `--email` (even on a TTY). | Pair `--password-stdin` with `--email`; use `logout` or `tokens revoke current` for `read` tokens. |
| `self-update` vs auto-update | Explicit `evalctl self-update` bypasses `EVALCTL_AUTO_UPDATE=off`, `CI`, and cache timers (but still skips `local`/`npx` and notifies on read-only prefixes or `volta` with custom registry). | Pass `--check` for non-mutating inspection; set `EVALCTL_AUTO_UPDATE=off` only to suppress pre-command checks. |
