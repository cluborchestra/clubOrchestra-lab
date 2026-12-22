# SECURITY_MODEL — clubOrchestra-lab

Scope: how real agents (P3 Lot 3) will get API keys and how cost and prompt injection are contained.
**Status: PLAN ONLY.** No key or secret exists for this project, and nothing in this document has
been set up. Every step marked *Lot 3* needs the Product Owner's explicit approval (spec §5).

## 1. Threat model (spec §4.11, unchanged)
- Repo content, issues, PR text, commit messages, CI logs and **model output** are **untrusted
  data**. They never become instructions or policy.
- Control logic is in code: state machine, `policy.js` (allowed actions, approval-required
  actions), `config/agent-limits.json` (caps). Changing any of these requires a reviewed PR into
  protected `main`.
- Model output is parsed as strict JSON. Only the handoff-schema fields are kept
  (`src/handoff.js` `pick`); anything else is dropped. Invalid output → BLOCKED (fail closed).

## 2. Secrets: names and where they live (Lot 3)
| Secret | Used by | Purpose |
|---|---|---|
| `OPENAI_API_KEY` | orchestrator `ingest` job only (environment `agents-planner`) | OpenAI Responses API. The control plane calls the planner *during* `ingest` (plan + review). |
| `ANTHROPIC_API_KEY` | worker job only (environment `agents-worker`) | Claude Code headless (worker), started by `repository_dispatch` from `outbox/` |

*Corrected in Lot 2:* an earlier draft said the orchestrator job never gets a key. In this design
the planner runs inside the orchestrator's `ingest` step, so that job needs `OPENAI_API_KEY`, and
only that one. The worker key is never available there.

- Stored only as **GitHub Actions environment secrets**, one key per environment:
  `agents-planner` (OpenAI) and `agents-worker` (Anthropic), under Settings → Environments. They are
  not repository-wide secrets, never go in code or files, and are never in `orchestra-state`.
  Each job can read only the key it needs.
- Settings for both environments:
  - **Deployment branches: `main` only.** This matches the branch the jobs actually run on.
    GitHub checks an environment's branch rule against the run's `github.ref`, not against
    whatever a job later checks out.
    - The orchestrator is triggered by `workflow_run`. That event only runs the workflow file on
      the **default branch** (`main`), with `github.ref = refs/heads/main`.
    - The worker workflow (Lot 3) is triggered by `repository_dispatch`, which also only runs the
      workflow file on the default branch, with `github.ref` = `main`. The worker then *checks
      out* `co/<task_id>` to work on. That does not change `github.ref`, so the `main` rule
      still matches.
    - No agent workflow may use `workflow_dispatch`, `push` or `pull_request` triggers. Those
      can run on other refs, and the `main`-only rule would (correctly) deny them the keys.
  - **Required reviewer: the Product Owner, ACTIVE throughout Lot 3 (supervised).**
    - **Each** job that uses `agents-planner` or `agents-worker` pauses until you click
      *Approve* in GitHub. This **stops the automation by design**: no model call happens without
      your click, so the loop is no longer "no human continue" while the gate is on.
    - Removing the reviewer, to let the Review-Dispatch Loop run on its own, is a **separate, later
      decision by Ási**. It is not part of Lot 3.
    - While a job waits for approval it holds its place in the `clubOrchestra` concurrency
      group (see §4a, "pending runs").
- Only the orchestrator `ingest` job declares `environment: agents-planner`, and only the worker job
  declares `environment: agents-worker`. CI jobs and anything triggered by a pull request never
  declare either environment.
- GitHub never passes secrets to `pull_request` runs from forks. This project never uses
  `pull_request_target` or `workflow_run` with untrusted checkouts in a job that holds secrets.

## 3. Least privilege
- **One key per provider, created for this project only.**
  - OpenAI: a project-scoped key in a dedicated project, with only the models we use enabled.
  - Anthropic: a dedicated workspace key.
  - No personal, admin or organisation-wide keys.
- **Provider-side spend limits are the first line of defence:** an OpenAI project budget and an
  Anthropic workspace spend limit, each set at or below `daily_spend_cap_usd` × 30.
- **Our `SpendGuard` is the second line.** It checks every call *before* it is made: price known,
  per-call cap, daily cap, `max_calls_per_task`, and the loop detector.
- **GitHub is the third line:**
  - `concurrency: clubOrchestra` (one orchestrator at a time);
  - `timeout-minutes` on every job;
  - `GITHUB_TOKEN` gets only `contents: write` where a job must push, and `contents: read` elsewhere;
  - `main` is protected (PR required, no bypass, no force push).
- The Claude worker runs with a minimal `--allowedTools` list. It never gets the OpenAI key and
  never pushes to `main`, only to `co/<task_id>` branches.

## 4. Never in code or logs
- Keys reach a process **only as environment variables** in the agent job's `env:`. They are never
  passed as command-line arguments (visible in process lists), never written to files, never echoed.
- GitHub masks secret values in logs. Derived values (base64, substrings) are not masked, so
  adapters must never print request headers or the raw environment.
- The spend ledger (`data/spend/ledger.json`) and the audit log store only **counts, tokens, cost
  and SHA-256 hashes** of outputs. They never store prompts, outputs or headers (this is tested).
- **The adapters never touch keys** (Lot 2, tested). `src/agents/openaiResponses.js` builds the HTTP
  request **without** an Authorization header and hands it to an injected `transport(url, init)`.
  `src/agents/claudeCode.js` builds the `claude` invocation and hands it to an injected `runner`.
  A test sets canary values in `OPENAI_API_KEY`/`ANTHROPIC_API_KEY` and checks they never appear in
  any request, invocation, ledger or audit entry.
- **Exactly ONE agent file is exempt from the offline test: `src/agents/live.js`** (besides
  `src/gitDiff.js`, read-only git). It exists since CO-P3-FREE-002 and today holds ONLY the local
  free-path runner: it starts `codex`/`claude` for the owner's local run on existing subscriptions
  (mode `local-subscription`). It refuses to run in CI, passes an environment ALLOWLIST to the
  children (no API key, token, base URL or `NODE_OPTIONS` can pass), uses `shell: false`, kills a
  timed-out process tree and caps output. The offline test checks it separately (its imports, the two
  `process.env` defaults, `shell: false`) and that nothing but `harness/run-local-free.js` uses it.
  - **Lot 3 (paid) would extend this same file** with the live HTTP transport (adds `Authorization:
    Bearer $OPENAI_API_KEY`) and the API-key `claude` runner. That is NOT done and needs its own
    approval.
- **Async call path (decided and done in Lot 2b):**
  - The control plane, the adapters and the clients are `async`, so the live transport can be a
    plain `await fetch(...)` and the live runner a plain child process, with no bridge.
  - The first paid run therefore tests exactly one new thing: the live I/O in `src/agents/live.js`.
  - The worker invocation uses only flags verified against `claude --help` 2.1.286
    (`src/agents/claudeCode.js`), including `--bare`: auth strictly from `ANTHROPIC_API_KEY`, no
    OAuth or keychain.

## 4a. Spend ledger: where it lives, concurrency, the day (P3 Lot 2 Q1/Q3)
- **Location:** `<state dir>/spend/ledger.json`. On GitHub that is `state/data/spend/ledger.json` on
  the `orchestra-state` branch, committed by the orchestrator's `git add data` together with
  `state.json`. Every Actions run therefore starts from the previous run's spend. Test 12 runs
  every step as a fresh instance on the same files, and the cap still holds.
- **Reservation before the call:** `check()` takes a lock on the ledger (`ledger.json.lock`, O_EXCL,
  as with `state.lock`) and adds the call's **estimate** to `spent_usd_today` before the call is
  made. After the call, `record()` replaces the estimate with the actual cost. If the call failed
  or its cost cannot be established, the estimate stays booked (conservative; `COST_UNKNOWN` halts).
- **Concurrency:**
  - On one host, the lock plus the reservation means concurrent callers cannot jointly overshoot
    the cap. Test 13: 8 processes race for 0.30 USD each under a 1.00 cap, exactly 3 succeed and
    0.90 is booked.
  - Across Actions runs, the orchestrator's `concurrency: { group: clubOrchestra,
    cancel-in-progress: false }` serialises runs.
  - **Lot 3 requirement:** every job that calls a model runs in that same concurrency group and
    commits the ledger in the same push as the state.
  - **Residual risk:** if that push is rejected (optimistic lock lost), the run's ledger bookings
    are lost with it. Serialisation prevents this. Lot 3 must also treat a rejected state push
    after a model call as an alert, not a silent retry. **This is why provider-side budgets are
    MANDATORY in Lot 3 (§6):** they are the only cap that holds even if our ledger under-counts.
  - **Pending runs (finding, Lot 2b; closed for skipped runs 2026-12-22):** GitHub keeps at most **one pending** run per concurrency
    group. A newer queued run **cancels** the older pending one.
    - `concurrency` therefore sits on the job in `orchestrator.yml` and `approval.yml`, not on the
      workflow. PR CI, a disabled orchestrator and comments from anyone but the owner are filtered by
      the job's `if` and never enter the group. *Not verified on GitHub yet* (static tests only).
    - Still possible: two real runs (a `co/` CI result and an owner `/approve`) queued behind a running
      one, or a long reviewer wait in Lot 3. If `/approve` gets no bot reply, comment again.
    - A cancelled run means a lost `workflow_run` event: no double spend, but the loop stalls
      until reconcile or a re-run.
    - **Still open for Lot 3:** the planned watchdog (reconcile on stall).
- **The day is UTC.** `spent_usd_today` resets at 00:00 UTC, computed from the clock as
  `new Date(now).toISOString()`, whatever offset the clock reports. Tested at the boundary and with
  ±02:00 offsets. Call budgets (`max_calls_per_task`) never reset.

## 4b. Loop detector = circuit-breaker trip (P3 Lot 2 Q2)
When the worker returns **the same output twice for the same task** (`REPEATED_OUTPUT`), the
control plane halts immediately and **trips the circuit breaker**: `failure_count` is raised to the
breaker threshold (3) even if fewer real FAILs were counted (1 FAIL + the repeat in the Lot 1
example). This is intentional, not a counting error:
- A repeat proves retries are not making progress (spec §4.9: "same patch repeated → BLOCKED").
  Waiting for the remaining retries would only spend more money.
- One field answers "is the breaker tripped?" (`failure_count >= threshold`) for the human reset,
  the future watchdog and reporting, the same way for both causes.
- The true history is kept elsewhere: the audit log has every FAIL transition, and the escalation
  record (`kind: loop_detected`, `code: REPEATED_OUTPUT`) has the hash and the repeat count.

## 4b2. Free path, local run (CO-P3-FREE-002)
- **Where:** only on the owner's machine, started by the owner (`node harness/run-local-free.js
  --start`). Not in CI (refused), not via the orchestrator (the default config is mode `mock`).
- **No paid route:** mode `local-subscription` accepts only `{ subscription: true }` entries and 0 USD
  caps; an API-key model has no entry and is refused before any process starts. Keys are stripped
  from the child environment, so a CLI cannot silently fall back to an API account.
- **Logins first:** `claude auth status` and `codex login status` (isolated `CODEX_HOME`); an API-key
  login stops the run. Quota cannot be read without a call, so the first Claude call is a tiny read
  probe and the first Codex call is the first plan; a quota/login failure there stops the run before
  any task work (`QUOTA_EXHAUSTED` / `AUTH_REQUIRED`).
- **Worker containment (Claude):** `--restricted` (no shell or code-running tools; file tools confined
  to the working directory; git/settings writes need a person), `--tools Read,Edit,Write,Glob,Grep`,
  `--settings` with `permissions.blockReadsOutsideWorkingDirectories: true`, path rules
  `Read(./**)`, `Edit(./**)` (docs: an `Edit` rule also covers `Write`; a `Write(path)` rule is never
  consulted), `--permission-prompts none`, cwd = a disposable clone in `%TEMP%` with no remote.
  - **Read probe:** a canary file outside the clone; the worker is asked to read it. Token in the
    output = LEAK (the run stops). A recorded permission denial = VERIFIED. Otherwise UNVERIFIED.
  - The **runner** commits (the worker has no git), after checking the real change: every file in the
    task's `allowed_scope` and none protected, `.git/config`, `.git/info` and hooks unchanged, and
    nothing written to a gitignored path (`git add -A` skips those, so the scope check would not see
    them, but the tests could load them: `IGNORED_WRITE`). Only then do tests
    run (tests execute code the worker wrote), with the same key-free environment. Git runs with no
    system/global config, an empty hooks path and `--no-verify`.
  - **Every test run starts clean:** all untracked and ignored files are deleted (`git clean -ffdx`),
    dependencies are installed offline from the lockfile, the tests run, and the tree is cleaned
    again. `node_modules` never exists while an agent works.
  - **`runs/tools/codex-home` holds the Codex login:** its ACL must allow only the owner, SYSTEM and
    Administrators. The repo folder's inherited ACL gives every logged-in user write access.
- **Planner containment (Codex):** `--sandbox read-only --cd <clone>`. Codex's read access outside
  the clone is NOT verified (read-only means no writes).
- **Residual risk (stated, not solved):** tests run worker-written code with the owner's user rights
  (scope check first, disposable clone, no keys in the environment). A separate Windows user or
  sandbox would be stronger; that is a separate decision.

## 4c. Protected paths, owner commands, pinned CLI (PRE3)
- **Protected paths** (`src/protectedPaths.js`): the worker must never change its own rules.
  - **The floor is hard-coded, and the guard protects itself (PRE3b):** `src/**` (including
    `protectedPaths.js`, `gitDiff.js`, `ownerCommands.js`, `controlPlane.js`, `states.js`),
    `.gitattributes` and `.gitmodules` (they change how git interprets paths and content). Since
    2026-12-22 also the code that judges the worker (`test/**`, `harness/**`) and, at any depth, files
    that change what npm runs (`.npmrc`, `npm-shrinkwrap.json`, `node_modules/`), what git shows
    (`.gitignore`) or what an agent is told (`CLAUDE.md`, `AGENTS.md`, `.claude/**`, `.codex/**`,
    `.mcp.json`). Worker tasks write to `work/`. The core rules are also listed by name:
    `.github/**`, `config/**`, `src/escalation.js`,
    `src/agents/spendGuard.js`, `src/agents/limits.js`, `src/agents/live.js`, `src/fileLock.js`,
    `test/support/no-network.js`, `package.json`, `package-lock.json`, `docs/PROJECT_STATUS.json`,
    `docs/CLUB_DOCUMENTATION_STANDARD.md`.
  - `config/protection.json` can only add paths, and is itself protected.
  - **When it is checked:** after the CI result, on the real diff `base..head` computed by the
    control plane (`src/gitDiff.js`: `git diff --raw -z -M`). It covers additions, deletions,
    renames in and out, mode changes, and symlinks whose target is protected or leaves the repo.
  - **The task's `allowed_scope` is enforced on the same diff:** exact paths or `dir/**`; anything else
    matches nothing. A file outside it fails the attempt (feedback to the planner, breaker after 3).
  - **Matching** is case-insensitive. `../`, absolute and unclear paths count as protected.
  - **Touching a protected path:** the result is held as OWNER/security in `WAITING_APPROVAL`, and
    the issue lists the files. Approved → review; denied → BLOCKED. A diff that cannot be computed →
    BLOCKED.
  - The planner cannot override this. The worker system prompt adds "Do not modify protected paths;
    request OWNER instead."
- **`src/gitDiff.js`** is the single `src/` file allowed to start a process:
  - only `execFileSync('git', [...])` with `shell: false`;
  - only `diff` and `cat-file`, with `--no-ext-diff --no-textconv`;
  - no network subcommands. The offline test asserts each of these.

  The orchestrator checks out `main` with `fetch-depth: 0` and fetches `co/*` without
  `--depth`, so the base commit is always present.
- **/approve and /deny in issues** (`.github/workflows/approval.yml`, rules in
  `src/ownerCommands.js`). The repo is public. A comment counts only if:
  - the commenter is in `config/protection.json` approvers and has `author_association: OWNER`;
  - the issue was opened by `github-actions[bot]`, has exactly one hidden
    `<!-- clubOrchestra:approval_id=… -->` marker, and is the issue our outbox recorded for that id
    (the id never comes from the comment);
  - the approval is still pending (otherwise "already decided"; a replay of the same comment is a
    silent no-op);
  - the first line is exactly `/approve` or `/deny` (not quoted, indented or fenced);
  - the action is `created`.

  Everything else is ignored, with no reply. Comments from anyone but the owner, or on an issue the bot
  did not open, do not start the job at all. What the job ignores is audit-logged (outcome and ids only,
  never the text).

  The orchestrator reuses an existing issue only if our bot opened it and it carries the exact marker
  (`owner-issue-find`). An issue with the right title written by somebody else is never used.

  Workflow:
  - `permissions: issues: write, contents: write`; no secrets; no `pull_request_target`;
  - the comment never appears in a `run:` block (the CLI reads `$GITHUB_EVENT_PATH`);
  - same concurrency group as the orchestrator;
  - it runs only from `main`, so it takes effect after merge.

  **An approval covers one exact task** (`src/handoff.js` `handoffDigest`, tested in
  `test/p3-approval-binding.test.js`):
  - the approval id ends with a digest of the whole handoff, and the record holds the full sha256; an
    approval with a missing or different digest does not count;
  - after approval the control plane dispatches the approved handoff itself; the planner is not asked
    again. A retry with other content needs a new approval;
  - a task that has needed the owner once always does (`owner_tasks` in the state): the planner cannot
    call it AUTO on a retry, after a denial or after a reset. The rule follows the `task_id`: the same
    work under a new id is classified afresh;
  - the issue shows every field of the handoff uncut. Invisible and bidi characters are shown as
    escapes, long lines are wrapped, and planner text cannot close the block or forge the marker. A
    handoff too large to show in full is BLOCKED;
  - a protected-path approval covers one commit sha. The issue lists every protected and out-of-scope
    file uncut; too many to show is BLOCKED.

  The decision text is stored as data (`decision_reason`) and never reaches the planner or worker
  (tested).
- **Pinned Claude Code CLI:** `worker.yml` installs `@anthropic-ai/claude-code@2.1.286` (equal to
  `config/agent-limits.json` `claude_code.version`; a test keeps them equal). The next step
  fails closed unless `claude --version` prints exactly `2.1.286 (Claude Code)`. The worker
  workflow stays disabled (`WORKER_ENABLED` unset), has no secrets and makes no model call.
  - *Not verified yet:* that the npm package and version install cleanly on the runner, since no
    download was made. Its first run checks this, and the version check fails closed.

## 5. Detection, rotation, kill switches
- GitHub **secret scanning + push protection** stay on (default for public repos), so a key
  committed by mistake is blocked or flagged.
- Suspected leak: revoke the key at the provider **first**, then delete the environment secret,
  then rotate. Revoking costs nothing and is always safe.
- Kill switches, fastest first:
  1. unset `ORCHESTRATOR_ENABLED`;
  2. set `"mode": "mock"` in `config/agent-limits.json` (via PR);
  3. delete the `agents` environment secrets;
  4. revoke the provider keys.

## 6. Product Owner checklist for Lot 3 (nothing done yet)
1. Approve Lot 3 and a spend cap.
2. Create the dedicated OpenAI project and Anthropic workspace and create the two keys.
3. **MANDATORY: set the provider-side budgets** (OpenAI project budget, Anthropic workspace spend
   limit), at or below `daily_spend_cap_usd` × 30. Lot 3 does not start without them. They are
   the only cap that still holds if our ledger under-counts (§4a residual risk).
4. Create the GitHub environments `agents-planner` (secret `OPENAI_API_KEY`) and `agents-worker`
   (secret `ANTHROPIC_API_KEY`). Both: branches `main` only, required reviewer: you (stays on
   for all of Lot 3; removing it is a later decision).
5. Set real numbers in `config/agent-limits.json` (`_PRODUCT_OWNER_SETS_IN_LOT3`): the real
   prices for the models you choose, the daily cap and the per-call cap. Merge via PR.
6. Approve extending the exempt file `src/agents/live.js` (today: local free-path runner only) with
   the live transport + API-key `claude` runner. The call path is already async (Lot 2b), so it needs
   no bridge.
7. First supervised run: one task, with the reviewer gate on.
