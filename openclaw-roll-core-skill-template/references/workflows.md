# Workflows

## Table of Contents

- [Inventory And Preflight](#inventory-and-preflight)
- [CLI-Served Skill Discovery](#cli-served-skill-discovery)
- [Known Agent, Unknown Tool](#known-agent-unknown-tool)
- [Known Agent + Tool](#known-agent--tool)
- [Prepared Reply And Variant Selection](#prepared-reply-and-variant-selection)
- [Batch Tool Calls](#batch-tool-calls)
- [Known Intent, Unknown Tool](#known-intent-unknown-tool)
- [Browser Tool Choice](#browser-tool-choice)
- [Browser Runtime Lifecycle](#browser-runtime-lifecycle)
- [Persistent Agent Recovery](#persistent-agent-recovery)
- [Local-Path Agent Refresh](#local-path-agent-refresh)
- [Check & Update Agents](#check--update-agents)
- [System Diagnostics](#system-diagnostics)
- [Env Drift Detection](#env-drift-detection)
- [Tool Call Failure Triage](#tool-call-failure-triage)
- [Scheduled Tasks](#scheduled-tasks)

## Inventory And Preflight

```bash
roll agent list
roll agent info <agent-name>
roll agent health --json
```

Use this order when the target agent is not yet fully understood:
- `roll agent list` to confirm the registered name
- `roll agent info <agent-name>` to inspect source, transport, runtime ownership, and env status
- `roll agent health --json` before calling tools on persistent agents

## CLI-Served Skill Discovery

```bash
roll skills list --json
roll skills get <agent-name> --json
roll skills path <agent-name>
```

Use this when an orchestrator needs the current agent instructions instead of stale bundled
knowledge.

| Command | Output | Use it for |
|---------|--------|------------|
| `roll skills list --json` | Registered skill names, descriptions, source labels, and optional paths | Build an agent inventory |
| `roll skills get <agent-name> --json` | `{ name, description, source, content, path? }` | Load the live `SKILL.md` text before planning tool calls |
| `roll skills get <agent-name> --include-references --json` | Skill document plus `references[]` | Load referenced `references/*` docs for deeper orchestration rules |
| `roll skills path <agent-name>` | Local `SKILL.md` path when available | Read adjacent references from a local-path agent |

Priority:
1. Use `roll skills get <agent-name> --json` for first-pass planning from the live registered skill.
2. Add `--include-references` only when the task needs stable identifier rules, routing keys,
   recovery steps, or referenced workflow docs.
3. Use `roll agent tools <agent-name> --json` for the exact runtime schema.
4. Use local reference files only after `skills path` confirms a filesystem-backed skill.

Boundary:
- `roll skills get` is documentation, not runtime schema.
- `--include-references` only returns referenced local `references/*` files. If `source` is
  `registry`, `references` is empty because Roll does not have adjacent files.
- `roll agent tools` is schema, not workflow guidance.
- If `source` is `registry`, do not assume adjacent reference files exist on disk.

## Known Agent, Unknown Tool

```bash
roll agent tools <agent-name> --json
```

Use this when the target agent is known but the exact tool name or `inputSchema` is not.

- Parse the JSON from stdout.
- Use `roll agent tools <agent-name>` without `--json` only for manual inspection.
- If a prior `roll run` or `roll ask` printed `Did you mean: ...` in stderr, treat it as a hint and re-discover here instead of choosing a tool name blindly.

## Known Agent + Tool

```bash
roll run <agent-name> <tool-name> --input-json '{...}' --json
```

Use this form for structured state changes, especially when the input contains arrays, nested
objects, or mode fields such as `applyMode`. Read the target skill and runtime schema before
constructing the JSON:

| Input pattern | Orchestrator rule |
|---------------|-------------------|
| Array field | Do not assume append semantics; use the target agent's documented meaning. |
| `replace` / `patch` mode | Choose `replace` for deterministic final state, `patch` to keep unspecified fields. |
| Documented clear sentinel | Pass the sentinel explicitly; omission usually means "leave unchanged". |
| State-changing call | Re-read or verify before reusing refs, indices, or cached lists. |

## Prepared Reply And Variant Selection

Use this when a preview/generate tool returns an opaque `preparedReplyId` and may also return neutral
`replyVariantSelection.options` such as `option_1` / `option_2`.

```bash
roll run browser-use-agent zhipin_generate_reply_preview \
  --input-json '{"browserInstance":"boss-a","conversationId":"..."}' --json
```

Decision branch:

| Preview output | Next step |
|----------------|-----------|
| `preparedReplyId` only | Call send. It may be a single draft or a preview-degraded dual group that send will close as `not_learned`. |
| `preparedReplyId` + `replyVariantSelection` | Default: call send with only `preparedReplyId`; send internally runs and caches the required Judge. |
| Optional decision preview | Call `zhipin_judge_prepared_reply({ preparedReplyId })`; it has no page side effects (`browserInstance` is optional in external CLI mode — follow the live schema in `roll agent tools browser-use-agent --json`). |
| Orchestrator chooses manually | Build `variantDecision` with `chosenOption: "option_1"|"option_2"` plus a concrete audit `reason`; optional fields follow the target schema. Do not infer hidden draft labels. |

Send and verify:

```bash
roll run browser-use-agent zhipin_send_prepared_reply \
  --input-json '{"browserInstance":"boss-a","preparedReplyId":"..."}' --json

roll run browser-use-agent zhipin_read_messages \
  --input-json '{"browserInstance":"boss-a","onlyUnread":true,"limit":5}' --json
```

Rules:

- Keep `preparedReplyId` tied to the workflow and `browserInstance` that created it.
- If the optional Judge returns `fallback:true`, omit `variantDecision`; send uses the recommended draft and submits a non-learning terminal outcome.
- If send returns `needs_confirmation`, retry with the same routing key, prepared artifact, decision inputs, reason, and approval object.
- `feedbackStatus:"accepted"|"duplicate"` means the terminal outcome is closed.
- `feedbackStatus:"queued"` means the candidate message was sent and the outbox will retry only the feedback POST.
- `feedbackStatus:"failed"` means the candidate message was sent but feedback has a gap. Never rerun send to repair `queued` or `failed`.
- `feedbackExpected:false` means the outcome is excluded from Beta learning; it still requires a `not_learned` terminal callback.
- Do not pass `signedEnvelope`, raw draft text, or preview-only strings through the orchestrator unless the target agent explicitly documents that contract.

## Batch Tool Calls

```bash
roll run --batch-stdin --json
```

Use this when an orchestrator already has multiple explicit tool calls and wants one Roll process.

Input can come from one of three sources:

| Source | Command | Use it when |
|--------|---------|-------------|
| Inline JSON | `roll run --batch-json '[...]' --json` | Small static batches |
| File | `roll run --batch-file ./batch.json --json` | Generated or large batches |
| Stdin | `roll run --batch-stdin --json` | Another process writes the batch |

The batch payload must be a JSON array:

```json
[
  { "agent": "browser-use-agent", "tool": "browser_status", "input": {}, "label": "status" },
  {
    "agent": "browser-use-agent",
    "tool": "zhipin_get_username",
    "input": {},
    "label": "recruiter"
  }
]
```

Batch item contract:

| Field | Required | Meaning |
|-------|----------|---------|
| `agent` | yes | Registered agent name |
| `tool` | yes | MCP tool name |
| `input` | no | JSON object, defaults to `{}` |
| `label` | no | Orchestrator label copied to the result |

Rules:
- Do not combine batch mode with positional `agent/tool`.
- Do not combine batch mode with `--input-json` or `--input-file`.
- Use `--bail` when later calls depend on all prior calls succeeding.
- Parse stdout as a JSON array. Each result keeps `index`, `agent`, `tool`, optional `label`,
  `ok`, and either `result` or `error`.
- In batch mode, one failed item usually makes the process exit non-zero. Still read stdout JSON
  because it contains the per-item failure and any prior successful results.
- Batch mode reduces CLI startup overhead, but it does not create implicit dataflow. The orchestrator
  still needs to read each result and construct the next explicit input.
- Batch mode executes items sequentially and waits for each tool call to finish. It does not surface
  per-item streaming progress.
- Batch mode does not inherit routing keys. If a target agent uses a field such as `browserInstance`,
  `tenantId`, or `workspaceId`, put that field in every item `input`.
- For dependent workflows, split the workflow into multiple batches:
  read batch -> parse/filter results -> generate/preview batch -> parse/filter results ->
  optional judge/decision batch -> parse/filter results -> side-effect batch.
- CLI batch mode only sequences explicit tool calls. It is not a substitute for a browser agent's
  bounded combined-execution or task tool, which may observe and check within one authorized call.

Example with an account/profile routing key:

```json
[
  {
    "agent": "browser-use-agent",
    "tool": "open_platform",
    "input": { "browserInstance": "boss-a", "platform": "zhipin" },
    "label": "boss-a-open"
  },
  {
    "agent": "browser-use-agent",
    "tool": "zhipin_get_username",
    "input": { "browserInstance": "boss-a" },
    "label": "boss-a-user"
  }
]
```

Result handling:

```text
batch stdout array
  -> for each item:
       ok=true  -> read result
       ok=false -> read error; decide retry/stop/recover
  -> never assume item N+1 consumed item N output
```

## Known Intent, Unknown Tool

```bash
roll ask "<natural-language intent>" --json
```

Handle `roll ask --json` like this:

| `status` | Meaning | Next step |
|----------|---------|-----------|
| `success` | Run is complete | Stop |
| `needs_input` | Router found a tool, but safe execution still needs input or runtime prerequisites | Read both issue arrays, resolve all items in one pass, then switch to `roll run` |
| `needs_confirmation` | Routing confidence was below the confirm threshold | Confirm the agent/tool explicitly, or bypass with `roll run` |
| `failed` | Routing, connect, or execute stage failed | Inspect `stage`, stderr diagnostics, and target-agent state |

For `needs_input`, the stdout JSON contains:

| Field | Meaning | Remediation |
|-------|---------|-------------|
| `validationIssues` | Input schema fields. Parent missing objects are recursively expanded to leaf fields and shown once per field | Collect the values and pass them with `roll run <agent-name> <tool-name> --input-json '{...}' --json` |
| `runtimeIssues` | Runtime prerequisites such as missing env | Prefer `roll config setup agent <agent-name>`; use `roll config explain agents.env.<agent-name>` to inspect required keys. Temporary shell exports are acceptable only for one-off retries |

Both arrays are returned at once, not layer-by-layer. Resolve the full set before retrying.

## Browser Tool Choice

Start with the live target skill and `roll agent tools <agent-name> --json`; the shared template does
not define browser tool schemas. Prefer a platform tool or enabled applicable workflow. For unknown
targets, observe and use a single fresh ref action when the next step needs host interpretation.
When a sequence and its checks are already clear, use controlled combined execution if the target
agent offers it and no intermediate host decision is needed. Delegate a complete goal to a task
executor only when the caller can supply its facts, permitted actions, and stopping point.

After any path, inspect partial actions and verify the original goal through an appropriate read.
Approval, fresh refs/snapshot IDs, and uncertain-outcome recovery still apply. `roll run --json`
does not provide Roll chat's internal observation history projection or `roll__observation` recall.
See [cross-agent orchestration](cross-agent-orchestration.md) for the full decision rules.

## Browser Runtime Lifecycle

Use this section for browser runtime cleanup without confusing it with agent service shutdown.

| Need | Command | Output/Effect |
|------|---------|---------------|
| Close one started browser runtime | `roll browser stop boss-a` | Closes `boss-a`; keeps `browser-use-agent` running; keeps profile/session data. |
| Close multiple started browser runtimes | `roll browser stop boss-a boss-b` | Closes only the listed instances; other started instances keep running. |
| Close all started browser runtimes | `roll browser stop --all` | Closes all browser runtimes managed by the current agent; the agent process stays available. |
| Delete browser profile/session data | `roll browser clear-data [browserInstance] --yes` | Deletes declared `userDataDir` / `sessionsDir` paths; run without `--yes` first for the dry-run plan. |
| Stop the service process | `roll agent stop browser-use-agent` | Stops `browser-use-agent`; later browser tool calls fail until the agent is started again. |

Decision flow:

```text
browser page/window/runtime stale
  -> read target agent SKILL/references for page-level reload/recovery tools
  -> run the documented recovery tool if available
  -> discard stale refs and re-read current page/list state
  -> if page recovery fails, roll browser stop <browserInstance>
  -> retry the target browser tool with the same browserInstance

all browser windows should close, service should stay usable
  -> roll browser stop --all

profile/session data must be reset
  -> roll browser clear-data [browserInstance]
  -> verify dry-run scope
  -> roll browser clear-data [browserInstance] --yes

service process unhealthy or env changed
  -> roll agent stop browser-use-agent
  -> roll agent start browser-use-agent
```

Boundary:
- `roll browser stop --all` is not the same as `roll agent stop browser-use-agent`.
- `roll browser stop` does not delete profile/session data.
- `roll browser clear-data` deletes declared browser data; it is not a runtime restart command.
- Do not scan operating-system browser processes or kill Chrome by port/path from orchestration code.

## Browser Page Recovery

Use this section when a page has stale in-document state, stale refs, broken selection, or a stuck SPA,
but the browser runtime and agent service are still responding.

Recovery order:

```text
roll skills get <agent-name> --include-references --json
  -> find the target agent's documented reload/recovery/semantic opener tools
  -> run the documented page recovery tool
  -> discard old @eN / business refs / page-derived handles
  -> run a fresh snapshot or domain-specific reader tool
  -> continue only with newly emitted refs and ids
```

Fallback:

```text
document/page recovery failed
  -> roll browser stop <browserInstance>
  -> reopen the platform/workflow with the same browserInstance
  -> re-read current state before side effects
```

Rules:

1. Prefer the target agent's recovery tool over raw URL navigation or runtime stop.
2. Never hardcode platform-internal recovery URLs in the shared Roll orchestrator.
3. Treat reload as page/document-state recovery, not guaranteed renderer memory reclamation.
4. Escalate to `roll browser stop` only when page-level recovery is unavailable or insufficient.
5. Escalate to `roll agent stop <agent-name>` only when `roll agent health --json` indicates the service process itself is unhealthy.

## Persistent Agent Recovery

```bash
roll agent info <agent-name>
roll agent health --json
# core-managed only:
roll agent start <agent-name>
roll agent health --json
```

Use this only when `roll agent info <agent-name>` shows a persistent runtime. If ownership is
`core-managed`, `roll agent start <agent-name>` can start or restart it; if ownership is
`external-managed`, fix the external service endpoint/process instead of asking Roll to start it.

For browser agents, distinguish process recovery from runtime recovery:

```bash
# Browser runtime/page state is broken, but the service is healthy:
roll browser stop boss-a
roll run browser-use-agent open_platform \
  --input-json '{"browserInstance":"boss-a","platform":"zhipin"}' --json

# Service process itself is unhealthy:
roll agent stop browser-use-agent
roll agent start browser-use-agent
roll agent health --json
```

## Local-Path Agent Refresh

```bash
roll agent remove <agent-name>
roll agent add /path/to/agent
roll agent info <agent-name>
```

Use this after upstream edits to:
- `SKILL.md`
- manifest/runtime metadata
- env declarations
- tool names or schemas

## Check & Update Agents

```bash
roll update --check
```

Use this to inspect available updates before applying. For `installed-package` agents, the output includes real npm version comparison (up-to-date / update-available / pinned-behind / unsupported-spec / unknown).

To apply all updates:

```bash
roll update [--skip-browser-setup]
```

For `installed-package` + `core-managed` agents, the update lifecycle is: stop → npm install → re-discover → setup → update store → restart. Note: setup may fail (e.g. browser runtime install), in which case the agent is marked `error` and a retry command is printed. For `pinned-behind` agents, `npm install` uses the original fixed spec — it will not auto-upgrade to latest.

`roll update --check` and `roll update` use the `install` section from `roll.config.yaml` for npm
version checks and npm installs:

```bash
roll config explain install.registry
roll config setup install
```

Equivalent YAML shape:

```yaml
install:
  registry: https://registry.npmmirror.com
  fetch-retries: 3
  prefer-offline: false
  network-timeout-ms: 120000
```

Rules:

- `registry` is opt-in; no registry value means npm default source.
- `fetch-retries` is applied to `npm view` / `npm install`; install commands also get Roll-level retry for network or timeout failures.
- `prefer-offline` defaults to `false` so update installs do not reuse stale npm metadata by default.
- Invalid `install` config stops update/install commands instead of silently switching to npm default source.

Both `roll update --check` and `roll update` also inspect the local config file. If the config `needs-migration` or is `invalid`, a notice is printed with suggested fix (`roll config migrate`). The `install` loader is independent from unrelated global migration notices, but the `install` section itself must be valid.

## System Diagnostics

```bash
roll doctor --json
roll doctor --fix-plan --json
roll doctor --fix --json
```

Use this when tool calls fail unexpectedly or env setup is unclear. Checks Node.js version, config validity, LLM provider keys, data directory, registered agents, and per-agent env requirements.

`--json` outputs `CheckResult[]` where each entry has `name`, `status: "ok" | "warn" | "fail"`, and `message`. With `--fix-plan`, entries can include `fix`. With `--fix`, the JSON also includes fix results. Parse stdout only. For per-key env declaration and runtime labels, follow with `roll agent info <agent-name>`.

Decision flow:

```text
unexpected failure / unknown setup
  -> roll doctor --json
      all ok:
        continue to agent-specific checks
      warn/fail:
        -> roll doctor --fix-plan --json
            no fix:
              report the check message and ask for explicit user action
            safe fix proposed:
              -> roll doctor --fix --json
              -> rerun roll doctor --json
```

Follow-up based on output:
- `needs-migration` → `roll config migrate`
- Missing env → `roll config explain agents.env.<agent-name>` then `roll config setup agent <agent-name>`
- Agent count is 0 → `roll agent install <package>` or `roll agent add <path>`
- Stale core-managed runtime metadata → `roll doctor --fix`
- Missing `agents.dataDir` → `roll doctor --fix`

Safe-fix boundary:
- `roll doctor --fix` only applies known safe repairs: config migration with backup,
  `agents.dataDir` creation, and orphan runtime metadata cleanup.
- It does not install packages, edit arbitrary env values, restart agents, or remove registered agents.

## Agent Health And Runtime Sidecar

```bash
roll agent info <agent-name>
roll agent health --json
```

Use this after `doctor` when a specific persistent agent still cannot be used.

Responsibilities:

| Command | Scope | Use it for |
|---------|-------|------------|
| `roll doctor --json` | Whole Roll installation | Config, data dirs, registered agents, env drift summary |
| `roll agent info <agent-name>` | One agent declaration | Source, transport, ownership, declared env, runtime env labels |
| `roll agent health --json` | One persistent runtime | Process/endpoint health and runtime sidecar consistency |

PR82 sidecar cases:

| Health symptom | Meaning | Orchestrator action |
|----------------|---------|---------------------|
| Version mismatch | Runtime metadata was written by another Roll version | Prefer `roll agent stop <agent-name>` then `roll agent start <agent-name>` if Roll owns lifecycle |
| Orphan sidecar / stale metadata | Sidecar exists but process is gone or unrelated | Run `roll doctor --fix --json`, then re-check health |
| PID mismatch | Metadata PID does not match the running process | Stop/start the core-managed agent; if external-managed, report to the user |
| Endpoint probe failed | Process metadata exists but MCP endpoint is not reachable | Start or restart only if `runtime ownership` is `core-managed` |

Boundary:
- `roll doctor --fix` can clean orphan core-managed runtime metadata.
- `roll doctor --fix` does not restart agents.
- `roll agent start` should be used only for agents Roll owns (`core-managed`).
- For `external-managed` agents, report the failing endpoint/process state instead of trying to
  control the process.

## Env Drift Detection

When a tool fails with an env-related symptom (e.g. upstream 401, missing config, unexpected endpoint behavior), don't assume `roll.config.yaml` alone is authoritative — the agent process may have been started before the yaml update, or may be inheriting values from the shell.

```bash
roll doctor --json
roll agent info <agent-name>
```

Use this pair when config and runtime may have drifted. `roll doctor --json` gives the fleet-level summary; `roll agent info <agent-name>` gives the per-key declaration and runtime labels.

| Command | What to read | Use it for |
|---------|--------------|------------|
| `roll doctor --json` | Fleet-level `CheckResult[]` summary such as `运行态漂移: ...` or `运行态缺失: ...` | Detect whether an env problem exists |
| `roll agent info <agent-name>` | Per-key declaration source plus runtime verification labels | Fix the exact key that drifted or is missing |

Per-key labels from `roll agent info <agent-name>`:

| Label | Meaning | Next step |
|-------|---------|-----------|
| `✓ from yaml (stable)` | Agent process sees the value and its fingerprint matches `agents.env` | None |
| `⚠ differs from yaml (ephemeral)` | Agent process sees a value that does **not** match `agents.env`; likely stale after a config edit or shadowed by shell export | Restart the persistent agent, or re-register the local-path agent |
| `⚠ from shell (ephemeral)` | YAML did not declare the key, but the agent process inherited it from the shell | Run `roll config setup agent <agent-name>` to persist it if needed; then restart |
| `✗ missing` | YAML declared the key, but the running agent process does not have it | Run `roll config setup agent <agent-name>` or fix `agents.env.<agent-name>`, then restart |

Remediation:
- Drift on `ephemeral` keys → `roll agent stop <name>` then `roll agent start <name>` (persistent services) or `roll agent remove` + `roll agent add` (local-path) to pick up the new yaml.
- `✗ missing` → `roll config explain agents.env.<agent-name>`, then `roll config setup agent <agent-name>`, then restart.
- If the agent is not running or exposes no diagnostic tool, `roll agent info <agent-name>` falls back to `运行态校验: 未校验（...）`. In JSON-oriented diagnostics, the underlying inspection state is `unverified`.

## Tool Call Failure Triage

```bash
roll agent info <agent-name>
roll agent health --json
roll run <agent-name> <tool-name> --input-json '{...}' --json
```

Diagnose in this order:
1. Is the agent registered under the expected name?
2. Does `roll agent info` report missing env?
3. Is the agent a persistent service that must be healthy before tool calls?
4. Does the target subagent's own doc still advertise the same tool name and input schema?

## Scheduled Tasks

Goal: run bounded unattended `roll chat` rounds on an interval or daily/weekly calendar rule and keep the ledger healthy. Registration and service changes require user intent; examples are not instructions to send live replies during a test.

1. Preflight (same machine and `--cwd` the schedule will use):

   ```bash
   roll doctor --json
   roll chat "hi" --json          # must return completed
   ```

2. Authorize before registering. Decide which tools the round may call without a human and put them in the config that `--cwd` resolves to:

   ```yaml
   runtime:
     approval:
       default: guarded
       overrides:
         browser-use-agent.zhipin_send_prepared_reply: auto   # example key format: <agent>.<tool>
   ```

   Anything left at `confirm` is denied during the run and reported in `pendingActions`; it does not block the schedule.

3. Register with a bounded prompt and capture the id. If the user asks for 20 automatic rounds:

   ```bash
   roll schedule add "回复最多 20 条未读消息，其余留到下一轮；不要调用需要确认的工具" \
     --name unread-reply --every 30m --rounds 20 --cwd /abs/workspace --json
   ```

   The prompt's “20 messages” limits work per round; `--rounds 20` separately limits the total
   automatic rounds. Match each limit to the user's request; omit `--rounds` for an unlimited task.
   Check `roll schedule add --help` when the installed version is uncertain: if `--rounds` is absent,
   report the need to upgrade instead of silently creating an unlimited task.

   For “tomorrow at 08:00, every 30 minutes, 20 rounds”, resolve tomorrow to an explicit date on
   the Roll host first. Replace the quoted date placeholder below; it is not literal CLI input:

   ```bash
   roll schedule add "<bounded prompt>" --name morning-replies \
     --every 30m --start-at "<YYYY-MM-DD>T08:00" --rounds 20 --cwd /abs/workspace --json
   roll schedule add "<bounded prompt>" --name daily-summary \
     --daily 08:00 --time-zone Asia/Shanghai --rounds 20 --cwd /abs/workspace --json
   roll schedule add "<bounded prompt>" --name weekly-summary \
     --weekly mon,wed,fri --at 08:00 --time-zone Asia/Shanghai --rounds 20 --cwd /abs/workspace --json
   ```

   Use exactly one of `--every`, `--daily`, `--weekly`. `--start-at` is optional for all three:
   for an interval it is the first execution; for a calendar rule it is a lower bound for matching
   local clock times. `--now` cannot be combined with `--start-at` or calendar rules. Pass optional
   `--notify-on-complete <inherit|on|off>` (default `inherit`) to control automatic completion
   notifications per schedule. Check the
   installed help for these flags; unsupported flags require an upgrade, not a lossy approximation.
   A daily/weekly rule runs once per matching date, not a new group of 20 half-hour rounds each day.

   Omitted time zones use the machine running Roll. Calendar rules persist that zone; changing the
   machine's zone later does not move existing tasks. `--time-zone` belongs to calendar rules.
   Local `--start-at` uses that calendar zone, or the host zone for an interval; an ISO offset or
   `Z` specifies an absolute instant. Read `nextRunAt` and the task-zone display in the result to
   verify the first execution. If creation/approval misses it, re-confirm a future time instead
   of silently removing `--start-at`. DST gaps skip the date without charging a round; folds use
   the earlier occurrence only. Interval claims re-anchor to actual claim time (08:07 → 08:37 for
   30m), whereas calendars find the next matching local date/time after the claim.

   In interactive chat, `roll__schedule_create` uses a single `recurrence` object:
   `{ kind: "interval", every: "30m" }`, `{ kind: "daily", time: "08:00", timeZone: null }`,
   or `{ kind: "weekly", time: "08:00", timeZone: "Asia/Shanghai", weekdays: [1, 3, 5] }`
   (Monday = 1, Sunday = 7). `startAt`, `rounds`, `maxRun`, and `notifyOnComplete` are independent
   top-level fields. Do not send top-level `every/calendar`. The strict model contract requires
   `startAt`, `cwd`, `rounds`, `maxRun`, `notifyOnComplete` (`"inherit"|"on"|"off"|null`), and
   calendar `timeZone`; use `null` for their defaults. CLI flags are unchanged.
   “Today at 14:20, two rounds” supplies no interval: ask how far apart the rounds should be;
   do not turn it into a daily task. Once information is complete, use the single built-in
   confirmation, including first execution, estimated second execution, saved zone and total quota.
   A repeated identical invalid create call stops the current inference sequence; correct the
   indicated fields or ask the user instead of resubmitting unchanged arguments.

   One successful automatic invocation insertion consumes one round even if startup fails, the
   run fails or is cancelled, or no unread messages exist. Retries keep the same round; `add --now`
   consumes a round and manual `run-now` does not. Pause/resume, daemon restart and history cleanup
   retain the counter. Missed periods consume nothing, so 20 rounds every 30 minutes need not finish
   within 10 hours. Repeating an in-chat create request with the same active definition and limit
   reuses the task without resetting its count; an unlimited task is a different definition.
   CLI `add` does not provide that deduplication: after an ambiguous result, inspect existing
   definitions before adding again. Compare the full rule and quota, not just the name.

   Keep each round well under the run cap (1 hour by default); use the interval, not one long run, to drain a backlog. If a round genuinely needs longer, set the cap per schedule with `--max-run 6h` (60 s to 24 h) instead of asking for a global change.

4. Optionally test synchronously, only with separate authorization for immediate execution:

   ```bash
   roll schedule run-now <id> --inline --json
   ```

   - `status: completed` -> proceed.
   - `status: needs_confirmation` -> read `pendingActions`; either add overrides (then `roll schedule resume <id>` to re-record the authority digest) or rewrite the prompt to avoid those tools.
   - exit 1 with `error` -> fix the cause; a manual failure does not pause the schedule.
   - This manual test does not consume the automatic round quota.
   - It still performs real work and bypasses the future start time. Do not run it automatically
     on a reply-sending task requested for tomorrow. Use an isolated harmless rehearsal instead,
     or wait for the first authorized automatic run and inspect its result.
   - This inline attempt obeys the schedule's `--max-run` even without a daemon. On timeout it uses the same process-tree stop sequence as the daemon and exits 1.

5. Make triggers fire without a terminal:

   ```bash
   roll schedule service install
   roll schedule service status --json      # phase installed, daemon running
   ```

   Stop any `roll schedule daemon --foreground` process using the same data-dir before installing.
   Install is successful only after the managed daemon reports the matching service generation;
   `phase: installing` means startup or cleanup is incomplete and new claims remain blocked. Fix the
   reported cause, then rerun `service install` or `service restart` to recover.

   Use `roll schedule daemon --foreground` only for interactive debugging.

6. Monitor, handle approvals, and prune retention:

   ```bash
   roll schedule status --json              # daemon.liveness, daemon.requiresRestart, schedule counts, nextWakeAt
   roll schedule list --json                # per-schedule status, rounds, roundsDisplay, nextRunAt, lastError
   roll schedule runs <id> --json           # recent invocations and their results
   roll schedule list --status completed --json
   roll schedule inspect <invocation-id> --json
   roll schedule approvals --json           # pending / running / uncertain approval records (--all for history)
   roll schedule approve <approval-id> --yes --json          # human-authorized deterministic replay + continuation (--skip-continuation to skip model wrap-up)
   roll schedule reject <approval-id> --reason "..." --json  # decline a pending approval
   roll schedule test-notification --json   # verify desktop and Webhook (e.g. Feishu) notification channels
   roll schedule prune --json               # prune expired runs/threads and compact libraries (--max-age-days / --max-per-schedule / --skip-compact)
   # Human follow-up in a separate discussion:
   roll chat --from-run <invocation-id>     # optional --attempt N
   ```

   `rounds: { max: 20, started: 7 }` means seven automatic rounds have been consumed;
   `max: null` means unlimited. Use `roundsDisplay` to distinguish the last automatic round's
   execution, retry and cleanup from a newer manual run. Reaching `started == max` blocks the next
   round but does not prove the current run has settled. Wait for schedule `status: completed`,
   then inspect the invocation result separately: the plan may have ended with a failed last round.
   Preserve the completed task and history. Do not retry `resume`, reset the count, or automatically
   recreate a completed task. If the user explicitly requests more rounds on the same task, use
   `roll schedule extend <id> --rounds 30 --expected-max-rounds 20 --request-id <stable-id> --json`.
   A 20/20 task becomes 20/50. An interval waits one full interval from extension; a calendar
   waits for the next matching time in its saved zone. The recurrence and zone are preserved.
   Confirm current-config re-authorization, the preserved task/cwd and before/after limits.
   Every unfinished invocation, including manual runs, must settle first. Retry ambiguous results
   with the same request ID, expected maximum and rounds; replay is a no-op, not extra quota. Manual
   `run-now` remains available under the existing authority and singleton rules.
   Changing only the request ID while keeping the original expected maximum makes a successful
   request's retry fail the state/maximum check; it does not add quota again. Reuse the original ID
   to receive the already-applied receipt. Use a new ID and a newly read maximum only for a new
   user-requested extension.

7. Recover a `paused` schedule by reading `lastError`:

   | `lastError` says | Meaning | Action |
   | --- | --- | --- |
   | 权限边界已变化 / authority drift | `runtime.approval` or `runtime.shell` changed since `add` | Confirm the new boundary with a human, then `roll schedule resume <id>` (re-authorizes with current config) |
   | retry budget exhausted / exec error | 3 consecutive failed attempts on one trigger | Fix the cause, verify with `run-now --inline --json`, then `resume` |
   | `invocation … 运行超过 … ms` | The round exceeded the schedule's run cap | Shrink the prompt's per-round scope or re-register with a larger `--max-run`, verify with `run-now --inline --json`, then `resume` |
   | `exec 进程退出 code=…，未写入执行结果` | Exec was killed or crashed before writing a result | Fix the crash or external stop, verify with `run-now --inline --json`, then `resume` |
   | tree unsettled (`treeUnsettled: true`) | Exec finished but child processes survived | `roll schedule cancel <invocation-id> --kill`; use `--abandon` only if liveness is `unknown` and a human accepts the risk |

8. Teardown:

   ```bash
   roll schedule cancel <invocation-id> --kill   # only if a run is live
   roll schedule remove <id>
   roll schedule service uninstall               # stops the daemon; do it while no run is live
   ```

Rules:

- Never start `daemon --foreground` or `service install` from batch mode or a tool loop.
- Before upgrading an older scheduler ledger (current schema is `v12`), stop the old daemon and settle active runs and process trees. Then migrate through the new writable CLI entrypoint and start the new service; do not deliberately mix old and new writers. Migration retains tasks, runs, thread references, tree metadata, finite-round limits/counters/extension receipts, calendar rules, approval records, and completion-notification settings. Read-only queries (`list/show/status/runs/approvals --json` and history readers) support older readable ledgers (`v5–v12`) without migrating them, even when an old daemon blocks writable commands. `status` exposes `daemon.requiresRestart`; use that diagnostic to arrange a restart, never bypass the fence.
- If the SQLite conversation thread library itself reports `needs_migration`, stop all old and new CLI, desktop, and scheduler clients using that library, then run `roll runtime migrate --confirm-stopped-clients [--threads-dir <dir>] --json` to create a verified backup and upgrade it.
- On Node 22.6–22.11, query connections use `query_only` SQL write protection because native `readOnly` is unavailable; this is not an OS-level read-only file handle. Query paths do not create or migrate the ledger. Newer Node versions also use native `readOnly`.
- After upgrading roll or changing the Node install, run `roll schedule service restart` (refuses while a run is live; `--force` interrupts daemon-owned runs, while `run-now --inline` continues). `roll update` does this automatically after Agent maintenance when no run is live, preserves the installed scheduler data-dir, and prints a hint otherwise. Check `roll schedule service status --json` -> `binary.status` or the `Scheduler service` line of `roll doctor --json` when a schedule stops firing after a reboot.
- Do not use `--abandon` as a shortcut for `remove` or `cancel`; it leaves processes running.


## Generic browser form recovery

Respect an explicitly requested tool; otherwise prefer a matching platform tool or enabled workflow. For a generic multi-field form with supplied facts/text, field scope and a stopping point, prefer `browser_operate`, especially when dropdowns, dependent fields or editors require new observations. Delegate the complete field set without prescribing click order; being able to split the work into steps is not a reason to take over each field. Use `browser_execute` for short scripts with known steps, batch inputs and assertions; use single-step tools for one action, exploration before scope is known, or local corrections after delegation stops. `browser_execute` runs host-authored scripts and does not itself invoke Jev. Prepare missing text/facts before delegation; do not expand filling into saving or publishing.

- Read current input/textarea text with `const value = (await page.read(target)).value`; do not request `{attribute:"value"}`. Custom picker labels may live in `.text`; use a text assertion for those controls.
- `page.inspectControl(target,{panel})` and `page.choose(target,{label,panel})` take a **CSS string** for `panel` in the target frame, not a locator object. Prefer the returned `panelCss`. All scripts need `read` capability, including scripts that interact.
- On `invalid_argument`, follow the reported parameter path and signature. Do not take repeated snapshots to repair an API argument mistake. Read `actions[].executed` before resuming: completed or uncertain writes must not be replayed automatically.
- For form delegation, use `handoff.fields` to distinguish current satisfied/unknown/unsatisfied fields, and inspect `handoff.observationFresh`. `valueTruncated` marks excerpts, not exact readback. The response remains `verified:false`; verify against the original goal and inspect missing evidence once before correcting only mismatches. Step probabilities/internal page dumps are omitted; `handoff.totalSteps/omittedSteps` state action coverage.
- A repeated open/close or scrolling cycle returns `needs_reasoning`; do not send the same whole-form delegation unchanged. Check an observed editor entry before assuming hidden controls were removed by snapshot compression. Historical refs cannot be used as current action targets.
