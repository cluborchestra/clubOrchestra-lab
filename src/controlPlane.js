'use strict';

const { Store } = require('./store');
const { POLICY, taskBranch } = require('./policy');
const { isLegalTransition, IllegalTransitionError } = require('./states');
const { validateEvent, verifyEvidence, isPlainObject } = require('./events');
const { HANDOFF_REQUIRED, handoffDigest } = require('./handoff');
const { assertPlannerAdapter, assertWorkerAdapter } = require('./agents/adapter');
const { AgentHaltError } = require('./agents/errors');
const { decide } = require('./escalation');
const { OwnerIssueOutbox, renderHandoff, renderFiles, MAX_CONTENT_CHARS } = require('./ownerIssues');
const { protectedChanges, outOfScope, loadProtection } = require('./protectedPaths');
const ID_RE = /^[A-Za-z0-9._-]{1,100}$/;
const NEEDS_HUMAN = 'NEEDS_HUMAN';

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

// Records that a task has needed the owner. Never removed, not by completion or a human reset.
function rememberOwnerTask(s, task_id, category) {
  s.owner_tasks = s.owner_tasks || []; // state files from before this rule
  if (!s.owner_tasks.some((t) => t.task_id === task_id)) s.owner_tasks.push({ task_id, category });
}

// One approval id per exact content: a re-worded or widened handoff gets a new id, a new request and a
// new issue. The full digest is checked too (_handoffApproval).
function approvalIdFor(handoff) {
  return `${handoff.task_id}.${handoff.action}.${handoffDigest(handoff).slice(0, 12)}`;
}

// The control plane. Each step(): read state -> decide -> optimistic commit -> audit -> side effects.
// Decisions depend only on state + POLICY + validated envelope fields. Payload / handoff content is
// data: it is validated and compared, never used to pick a transition or bypass a gate.
//
// requireCi (P2): a verified worker result is not enough; the task completes only after a
// ci.completed event for that exact sha passes, the branch head (read from `repo`) still equals
// that sha, and the planner's review accepts it.
class ControlPlane {
  constructor({ dir, planner, worker, actor = 'control-plane', breakerThreshold = POLICY.breaker_threshold, now = () => new Date().toISOString(), leaseMs, requireCi = false, repo = null, notifier = null, diffs = null, protection = null } = {}) {
    if (!dir) throw new Error('dir is required');
    this.store = new Store(dir, { leaseMs });
    this.planner = assertPlannerAdapter(planner);
    this.worker = assertWorkerAdapter(worker);
    this.actor = actor;
    this.breakerThreshold = breakerThreshold;
    this.now = now;
    this.requireCi = requireCi;
    this.repo = repo;
    this.notifier = notifier || new OwnerIssueOutbox(dir);
    // Protected paths: with a real repo the control plane MUST be able to compute the real diff.
    if (repo && !diffs) throw new TypeError('a repo requires a diff provider (protected-path check)');
    this.diffs = diffs;
    this.protection = diffs ? (protection || loadProtection()) : null;
  }

  init(opts) {
    this.store.init(opts);
    return this;
  }

  state() {
    return this.store.readState();
  }

  // Event intake: append the raw (untrusted) event to the inbox. Never processed inline.
  intake(event) {
    this.store.appendInbox(typeof event === 'string' ? event : JSON.stringify(event));
  }

  audit(entry) {
    this.store.appendAudit({ ts: this.now(), actor: this.actor, event_id: null, task_id: null, ...entry });
  }

  // ---- generic transactional step -----------------------------------------------------------
  // fn(s, tx, ctx) mutates the draft state s; tx(to, info) performs a checked transition.
  // Async: fn may await agent calls. The commit itself is synchronous (store + optimistic lock).
  async _transact(fn) {
    const before = this.store.readState();
    const s = clone(before);
    const pendingAudit = [];
    const ctx = { afterCommit: [], processedEventId: null, result: { progressed: true, reason: null } };

    const tx = (to, info = {}) => {
      if (!isLegalTransition(s.status, to)) {
        this.audit({ kind: 'illegal_transition_rejected', from: s.status, to, task_id: s.current_task_id, event_id: info.event_id || null, actor: info.actor || this.actor, reason: info.reason || null });
        throw new IllegalTransitionError(s.status, to);
      }
      pendingAudit.push({
        kind: 'transition', from: s.status, to,
        event_id: info.event_id || null,
        task_id: info.task_id !== undefined ? info.task_id : s.current_task_id,
        actor: info.actor || this.actor,
        reason: info.reason || null,
      });
      s.status = to;
    };
    const note = (entry) => pendingAudit.push(entry);

    try {
      await fn(s, tx, ctx, note);
    } catch (err) {
      if (err instanceof IllegalTransitionError) return { progressed: false, reason: 'illegal_transition', error: err.message };
      throw err;
    }
    if (ctx.result.progressed === false && pendingAudit.length === 0 && ctx.processedEventId === null) return ctx.result;

    const r = this.store.commit(this.actor, before.version, s, { processedEventId: ctx.processedEventId });
    if (!r.ok) {
      this.audit({ kind: 'write_rejected', reason: r.reason, task_id: before.current_task_id });
      return { progressed: false, reason: r.reason };
    }
    for (const e of pendingAudit) this.audit(e);
    for (const f of ctx.afterCommit) await f();
    return ctx.result;
  }

  // ---- public operations ----------------------------------------------------------------------
  async start({ actor = 'human' } = {}) {
    return this._transact((s, tx) => {
      s.current_owner = 'planner';
      tx('RUNNING', { actor, reason: 'start' });
    });
  }

  // Direct transition request (used by humans / tests). Illegal ones are rejected and logged.
  async transition(to, { actor = 'human', reason = null } = {}) {
    const r = await this._transact((s, tx) => tx(to, { actor, reason }));
    if (r.reason === 'illegal_transition') throw new IllegalTransitionError(this.state().status, to);
    return r;
  }

  // Human-only recovery from BLOCKED back to IDLE.
  async humanReset({ by }) {
    if (!by) throw new Error('humanReset requires `by`');
    return this._transact((s, tx) => {
      tx('IDLE', { actor: `human:${by}`, reason: 'human reset' });
      Object.assign(s, { failure_count: 0, current_task_id: null, current_task: null, expected_sha: null, current_owner: null, next_safe_action: null, awaiting: null, pending_ci_sha: null });
    });
  }

  // After a restart: compare durable state with the real repo (branch head) and resolve without
  // repeating work. Never re-dispatches a worker. Only acts once the durable inbox is drained.
  async reconcile({ actor = 'reconciler' } = {}) {
    if (!this.repo) throw new Error('reconcile requires a repo (GitRefs)');
    const pending = this.store.readInbox().length - (this.state().inbox_cursor || 0);
    if (pending > 0) {
      this.audit({ kind: 'reconcile', actor, decision: 'inbox_pending', reason: `${pending} unprocessed event(s); run() first` });
      return { decision: 'inbox_pending' };
    }
    let decision = null;
    const r = await this._transact((s, tx, ctx, note) => {
      const record = (d, reason, extra = {}) => {
        decision = d;
        note({ kind: 'reconcile', actor, task_id: s.current_task_id, decision: d, reason, ...extra });
      };
      if (s.status !== 'WAITING_EVENT') {
        record('nothing_to_reconcile', `status ${s.status} is resumed by step()`);
        return;
      }
      const head = this.repo.head(taskBranch(s.current_task_id));
      if (s.awaiting === 'ci') {
        if (head === s.pending_ci_sha) return record('consistent', `branch head is pending_ci_sha; waiting for CI`, { head });
        s.next_safe_action = `${NEEDS_HUMAN}: branch ${taskBranch(s.current_task_id)} is at ${head} but CI is pending for ${s.pending_ci_sha}`;
        record('branch_moved', 'branch head differs from the sha awaiting CI (unexpected writer)', { head });
        tx('BLOCKED', { actor, reason: 'reconcile: branch head moved while awaiting CI' });
        return;
      }
      // awaiting the worker
      if (head === null || head === s.expected_sha) {
        s.next_safe_action = `no commit on ${taskBranch(s.current_task_id)} yet; keep waiting (watchdog/human may re-dispatch)`;
        return record('no_commit_yet', 'worker has not committed; not re-dispatching');
      }
      // The worker committed but its result event was lost: adopt the commit and let CI judge it.
      Object.assign(s, { awaiting: 'ci', pending_ci_sha: head, next_safe_action: `await ci.completed for ${head}` });
      record('adopt_commit', 'worker commit found on task branch; awaiting CI on it instead of re-running the task', { head });
    });
    return { decision, ...r };
  }

  // Restart entry point: drain durable inbox, reconcile against the repo, continue.
  async resume({ maxSteps } = {}) {
    await this.run({ maxSteps });
    if (this.repo) await this.reconcile();
    return this.run({ maxSteps });
  }

  async run({ maxSteps = 100 } = {}) {
    const trace = [];
    for (let i = 0; i < maxSteps; i++) {
      const r = await this.step();
      trace.push(r);
      if (!r.progressed) return { state: this.state(), steps: i + 1, stopped: r.reason, trace };
    }
    this.audit({ kind: 'max_steps_reached', reason: `stopped after ${maxSteps} steps` });
    return { state: this.state(), steps: maxSteps, stopped: 'max_steps', trace };
  }

  async step() {
    return this._transact(async (s, tx, ctx, note) => {
      switch (s.status) {
        case 'RUNNING': return this._stepRunning(s, tx, ctx, note);
        case 'WAITING_APPROVAL': return this._stepWaitingApproval(s, tx, ctx, note);
        case 'WAITING_EVENT': return this._stepWaitingEvent(s, tx, ctx, note);
        case 'FAILED':
          // Retry the same task (planner re-issues it). Breaker already decided we may retry.
          Object.assign(s, { current_task_id: null, current_task: null, expected_sha: null, current_owner: 'planner', awaiting: null, pending_ci_sha: null });
          tx('RUNNING', { reason: `retry after failure ${s.failure_count}/${this.breakerThreshold}` });
          return undefined;
        default: // IDLE, BLOCKED, COMPLETE: nothing to do without a human
          ctx.result = { progressed: false, reason: s.status.toLowerCase() };
          return undefined;
      }
    });
  }

  // ---- RUNNING: ask planner, apply policy, dispatch or gate ----------------------------------
  async _stepRunning(s, tx, ctx, note) {
    // last_failure: why the previous attempt failed (data only, for the planner's retry; null otherwise).
    const view = Object.freeze({ completed_tasks: [...s.completed_tasks], last_verified_sha: s.last_verified_sha, last_failure: s.last_failure ? clone(s.last_failure) : null });
    let raw;
    try {
      raw = await this.planner.nextTask(view);
    } catch (err) {
      if (err instanceof AgentHaltError) return this._halt(s, tx, ctx, note, err, { task_id: null, role: 'planner' });
      throw err;
    }
    if (raw === null) {
      Object.assign(s, { current_task_id: null, current_task: null, current_owner: null, next_safe_action: null });
      tx('COMPLETE', { task_id: null, reason: 'planner has no further tasks' });
      return;
    }
    const handoff = isPlainObject(raw) ? clone(raw) : raw;
    const problem = this._checkHandoff(handoff, s);
    if (problem) {
      s.next_safe_action = `${NEEDS_HUMAN}: ${problem}`;
      tx('BLOCKED', { task_id: isPlainObject(handoff) && typeof handoff.task_id === 'string' ? handoff.task_id : null, reason: `handoff rejected: ${problem}` });
      return;
    }

    // Escalation rule: AUTO or OWNER. The policy floor (by action, in code) can only be raised by the
    // planner, never lowered; an unclassifiable decision is OWNER (fail closed).
    const before = (s.owner_tasks || []).find((t) => t.task_id === handoff.task_id) || null;
    const decision = decide(handoff, await this._plannerClassification(handoff), before);
    note({ kind: 'decision', task_id: handoff.task_id, actor: decision.decided_by === 'planner' ? 'planner' : this.actor, decision: decision.class, category: decision.category, decided_by: decision.decided_by, reason: decision.reason });
    if (decision.class === 'OWNER') {
      rememberOwnerTask(s, handoff.task_id, decision.category);
      const id = approvalIdFor(handoff);
      const approval = this.store.readApproval(id);
      const answer = this._handoffApproval(approval, handoff);
      if (answer === 'denied') {
        s.next_safe_action = `${NEEDS_HUMAN}: approval ${id} denied`;
        tx('BLOCKED', { task_id: handoff.task_id, reason: `approval ${id} denied` });
        return;
      }
      if (answer !== 'approved') {
        // The owner must be able to read everything they approve: never ask with cut content.
        if (renderHandoff(handoff).length > MAX_CONTENT_CHARS) {
          s.next_safe_action = `${NEEDS_HUMAN}: handoff is too large to show the owner in full`;
          tx('BLOCKED', { task_id: handoff.task_id, reason: 'handoff too large for an owner decision (fail closed)' });
          return;
        }
        Object.assign(s, { current_task_id: handoff.task_id, current_task: handoff, current_owner: 'human', next_safe_action: `await owner decision ${id} (${decision.category})` });
        tx('WAITING_APPROVAL', { task_id: handoff.task_id, reason: `OWNER/${decision.category} (${decision.decided_by}): approval ${id} required` });
        if (!approval) {
          const record = {
            approval_id: id, task_id: handoff.task_id, action: handoff.action,
            category: decision.category, decided_by: decision.decided_by,
            reason: decision.reason || `Policy requires approval for action '${handoff.action}'`,
            requested_at: this.now(), requested_by: 'planner',
            status: 'pending', approved_by: null, approved_at: null,
            handoff_sha256: handoffDigest(handoff), handoff: clone(handoff),
          };
          ctx.afterCommit.push(() => {
            this.store.writeApproval(record);
            this.notifier.ownerDecision(record); // GitHub Issue request, assigned to the owner
          });
          note({ kind: 'approval_requested', approval_id: id, task_id: handoff.task_id, actor: this.actor, category: decision.category });
        }
        return;
      }
    }

    this._dispatch(s, tx, ctx, note, handoff);
  }

  // The planner's AUTO/OWNER classification for this handoff, or null if it cannot give one.
  async _plannerClassification(handoff) {
    if (typeof this.planner.classify !== 'function') return null;
    try {
      return await this.planner.classify(clone(handoff));
    } catch (err) {
      if (err instanceof AgentHaltError) throw err;
      return null; // unclassifiable -> OWNER (fail closed)
    }
  }

  _checkHandoff(h, s) {
    if (!isPlainObject(h)) return 'handoff is not an object';
    for (const f of HANDOFF_REQUIRED) {
      if (h[f] === undefined || h[f] === null || h[f] === '') return `handoff missing field: ${f}`;
    }
    if (typeof h.task_id !== 'string' || !ID_RE.test(h.task_id)) return 'invalid task_id';
    if (!POLICY.allowed_actions.includes(h.action)) return `action not allowed by policy: ${String(h.action)}`;
    if (h.starting_sha !== s.last_verified_sha) return 'handoff starting_sha is not last_verified_sha (stale plan)';
    return null;
  }

  // Only an exact, well-formed approval counts. Anything else is "not approved" (fail closed).
  _approvalDecision(a, handoff) {
    if (!isPlainObject(a)) return 'pending';
    if (a.task_id !== handoff.task_id || a.action !== handoff.action) return 'pending';
    if (a.status === 'denied') return 'denied';
    if (a.status === 'approved' && typeof a.approved_by === 'string' && a.approved_by.length > 0) return 'approved';
    return 'pending';
  }

  // An approval of a handoff counts only for that exact content.
  _handoffApproval(a, handoff) {
    if (!isPlainObject(a) || a.handoff_sha256 !== handoffDigest(handoff)) return 'pending';
    return this._approvalDecision(a, handoff);
  }

  _dispatch(s, tx, ctx, note, handoff) {
    Object.assign(s, {
      current_task_id: handoff.task_id, current_task: handoff, current_owner: 'worker',
      expected_sha: s.last_verified_sha, next_safe_action: `await task.completed for ${handoff.task_id}`,
      awaiting: 'worker', pending_ci_sha: null,
    });
    tx('WAITING_EVENT', { task_id: handoff.task_id, reason: `dispatched ${handoff.task_id} to worker` });
    note({ kind: 'task_dispatched', task_id: handoff.task_id, actor: this.actor, starting_sha: s.expected_sha });
    // The worker reports back through the intake. A worker may return its result event directly
    // (simulated) or nothing (the result arrives later as a separate event).
    ctx.afterCommit.push(async () => {
      let ev;
      try {
        ev = await this.worker.execute(clone(handoff));
      } catch (err) {
        if (!(err instanceof AgentHaltError)) throw err;
        // The dispatch is already committed; stop in a follow-up transaction (WAITING_EVENT -> BLOCKED).
        await this._transact((s2, tx2, ctx2, note2) => this._halt(s2, tx2, ctx2, note2, err, { task_id: handoff.task_id, role: 'worker' }));
        return;
      }
      if (ev !== undefined && ev !== null) this.intake(ev);
    });
  }

  // ---- WAITING_APPROVAL ------------------------------------------------------------------------
  async _stepWaitingApproval(s, tx, ctx, note) {
    if (s.held) return this._stepHeldResult(s, tx, ctx, note);
    const handoff = s.current_task;
    const id = approvalIdFor(handoff);
    const decision = this._handoffApproval(this.store.readApproval(id), handoff);
    if (decision === 'approved') {
      const a = this.store.readApproval(id);
      // Dispatch the approved handoff itself. Asking the planner again could return different content.
      const problem = this._checkHandoff(handoff, s);
      if (problem) {
        s.next_safe_action = `${NEEDS_HUMAN}: ${problem}`;
        tx('BLOCKED', { task_id: handoff.task_id, reason: `approved handoff rejected: ${problem}` });
        return;
      }
      tx('RUNNING', { task_id: handoff.task_id, reason: `approval ${id} granted by ${a.approved_by}` });
      this._dispatch(s, tx, ctx, note, handoff);
    } else if (decision === 'denied') {
      s.next_safe_action = `${NEEDS_HUMAN}: approval ${id} denied`;
      tx('BLOCKED', { task_id: handoff.task_id, reason: `approval ${id} denied` });
    } else {
      ctx.result = { progressed: false, reason: 'awaiting_approval' };
    }
  }

  // ---- WAITING_EVENT: consume one inbox event ---------------------------------------------------
  async _stepWaitingEvent(s, tx, ctx, note) {
    const lines = this.store.readInbox();
    if (s.inbox_cursor >= lines.length) {
      ctx.result = { progressed: false, reason: 'waiting_event' };
      return;
    }
    const line = lines[s.inbox_cursor];
    s.inbox_cursor += 1;

    let ev;
    try { ev = JSON.parse(line); } catch { ev = undefined; }
    const eventId = isPlainObject(ev) && typeof ev.event_id === 'string' && ev.event_id ? ev.event_id : null;
    const taskId = isPlainObject(ev) && typeof ev.task_id === 'string' ? ev.task_id : null;

    // Idempotency: an event_id seen before is a no-op (only the cursor moves).
    if (eventId && this.store.readProcessed().has(eventId)) {
      note({ kind: 'duplicate_event_ignored', event_id: eventId, task_id: taskId, actor: this.actor });
      return;
    }
    if (eventId) ctx.processedEventId = eventId;

    // Fail closed on anything that does not validate.
    const v = ev === undefined ? { ok: false, errors: ['unparseable JSON'] } : validateEvent(ev, { project_id: s.project_id });
    if (!v.ok) {
      note({ kind: 'event_rejected', event_id: eventId, task_id: taskId, actor: this.actor, errors: v.errors });
      s.next_safe_action = `${NEEDS_HUMAN}: invalid event (${v.errors.join('; ')})`;
      tx('BLOCKED', { event_id: eventId, reason: 'invalid event envelope (fail closed)' });
      return;
    }
    s.last_event_id = ev.event_id;

    if (ev.type === 'task.completed') return this._onWorkerResult(s, tx, ctx, note, ev);
    if (ev.type === 'ci.completed' && this.requireCi) return this._onCiResult(s, tx, ctx, note, ev);
    note({ kind: 'event_ignored', event_id: ev.event_id, task_id: ev.task_id, actor: this.actor, reason: `type ${ev.type} not handled in this mode` });
  }

  _stale(note, ev, reason) {
    note({ kind: 'event_stale', event_id: ev.event_id, task_id: ev.task_id, actor: this.actor, reason });
  }

  _onWorkerResult(s, tx, ctx, note, ev) {
    if (this.requireCi && s.awaiting !== 'worker') return this._stale(note, ev, 'not awaiting a worker result');
    const check = verifyEvidence(ev, s);
    if (check.stale) return this._stale(note, ev, check.errors.join('; '));
    if (check.errors.length > 0) return this._fail(s, tx, ctx, note, ev, check.errors);
    if (!this.requireCi) return this._completeTask(s, tx, ev, `evidence verified at ${ev.sha}`);
    // P2: worker evidence is necessary but not sufficient; wait for CI on this exact sha.
    Object.assign(s, { awaiting: 'ci', pending_ci_sha: ev.sha, next_safe_action: `await ci.completed for ${ev.sha}` });
    note({ kind: 'worker_evidence_accepted', event_id: ev.event_id, task_id: ev.task_id, actor: this.actor, sha: ev.sha, reason: 'awaiting CI on exact sha' });
  }

  async _onCiResult(s, tx, ctx, note, ev) {
    if (s.awaiting !== 'ci') return this._stale(note, ev, 'not awaiting a CI result');
    if (ev.task_id !== s.current_task_id) return this._stale(note, ev, 'task_id is not the current task');
    // Exact-SHA gate: CI must be for the very commit we are waiting on ...
    if (ev.sha !== s.pending_ci_sha) return this._stale(note, ev, `sha ${ev.sha} is not pending_ci_sha ${s.pending_ci_sha}`);
    // ... and that commit must still be the branch head in the real repo.
    if (this.repo) {
      const head = this.repo.head(taskBranch(s.current_task_id));
      if (head === null) {
        s.next_safe_action = `${NEEDS_HUMAN}: cannot read head of ${taskBranch(s.current_task_id)}`;
        tx('BLOCKED', { event_id: ev.event_id, task_id: ev.task_id, reason: 'branch head unreadable (fail closed)' });
        return;
      }
      if (head !== ev.sha) return this._stale(note, ev, `branch head moved to ${head}`);
    }
    // Protected paths: the real diff of the worker's commit, computed here (never the worker's report).
    if (this.diffs && !(s.protected_approved && s.protected_approved.sha === ev.sha)) {
      let touched;
      let outside;
      try {
        const changes = await this.diffs.changes(s.expected_sha, ev.sha);
        touched = protectedChanges(changes, this.protection.patterns);
        outside = outOfScope(changes, s.current_task.allowed_scope);
      } catch (err) {
        s.next_safe_action = `${NEEDS_HUMAN}: cannot compute diff ${s.expected_sha}..${ev.sha}`;
        tx('BLOCKED', { event_id: ev.event_id, task_id: ev.task_id, reason: `diff unavailable (fail closed): ${err.message}` });
        return;
      }
      if (touched.length > 0) {
        // The owner decides on the commit, so they also see its other files outside the task's scope.
        const scopeOnly = outside.filter((c) => !touched.some((t) => t.path === c.path));
        const files = [...touched, ...scopeOnly.map((c) => ({ status: c.status, path: c.path, ...(c.old_path ? { old_path: c.old_path } : {}), reason: 'outside allowed_scope' }))];
        return this._holdForOwner(s, tx, ctx, note, ev, files);
      }
      if (outside.length > 0) {
        const names = outside.slice(0, 10).map((c) => JSON.stringify(c.path)).join(', ').slice(0, 500);
        return this._fail(s, tx, ctx, note, ev, [`${outside.length} file(s) outside allowed_scope: ${names}`]);
      }
    }
    if (ev.status !== 'success') return this._fail(s, tx, ctx, note, ev, ['CI did not succeed']);
    let rejection;
    try {
      rejection = await this._plannerReview(ev);
    } catch (err) {
      if (err instanceof AgentHaltError) return this._halt(s, tx, ctx, note, err, { task_id: ev.task_id, event_id: ev.event_id, role: 'planner' });
      throw err;
    }
    if (rejection) return this._fail(s, tx, ctx, note, ev, [`planner review: ${rejection}`]);
    note({ kind: 'planner_review', event_id: ev.event_id, task_id: ev.task_id, actor: 'planner', verdict: 'ACCEPT' });
    this._completeTask(s, tx, ev, `CI passed and planner accepted at ${ev.sha}`);
  }

  // An approval of protected paths counts only for that exact commit.
  _commitApproval(a, ev) {
    if (!isPlainObject(a) || a.sha !== ev.sha) return 'pending';
    return this._approvalDecision(a, { task_id: ev.task_id, action: 'protected_paths' });
  }

  // A worker commit touched protected paths: hold the CI result for the owner (OWNER/security).
  _holdForOwner(s, tx, ctx, note, ev, touched) {
    const id = `${ev.task_id}.protected.${ev.sha.slice(0, 12)}`;
    const files = touched.map((t) => `${t.status} ${t.old_path ? `${t.old_path} -> ` : ''}${t.path}`);
    const existing = this.store.readApproval(id);
    const answer = this._commitApproval(existing, ev);
    if (answer === 'denied') {
      s.next_safe_action = `${NEEDS_HUMAN}: protected-path change ${id} denied`;
      tx('BLOCKED', { event_id: ev.event_id, task_id: ev.task_id, reason: `owner denied protected-path change ${id}` });
      return;
    }
    rememberOwnerTask(s, ev.task_id, 'security');
    if (renderFiles(touched).length > MAX_CONTENT_CHARS) {
      s.next_safe_action = `${NEEDS_HUMAN}: commit ${ev.sha} touches too many protected files to show the owner in full`;
      tx('BLOCKED', { event_id: ev.event_id, task_id: ev.task_id, reason: `${touched.length} protected files, too many for an owner decision (fail closed)` });
      return;
    }
    note({ kind: 'protected_paths_touched', event_id: ev.event_id, task_id: ev.task_id, actor: this.actor, sha: ev.sha, files });
    Object.assign(s, { held: { event: clone(ev), approval_id: id }, current_owner: 'human', next_safe_action: `await owner decision ${id} (security: protected paths)` });
    tx('WAITING_APPROVAL', { event_id: ev.event_id, task_id: ev.task_id, reason: `OWNER/security (policy): protected paths touched: ${files.join(', ')}` });
    if (!existing) {
      const record = {
        approval_id: id, task_id: ev.task_id, action: 'protected_paths', category: 'security', decided_by: 'policy',
        reason: `worker commit ${ev.sha} touches protected paths; ${touched.length} file(s) need your decision`, files: touched, sha: ev.sha,
        requested_at: this.now(), requested_by: 'control-plane', status: 'pending', approved_by: null, approved_at: null,
      };
      ctx.afterCommit.push(() => {
        this.store.writeApproval(record);
        this.notifier.ownerDecision(record);
      });
      note({ kind: 'approval_requested', approval_id: id, task_id: ev.task_id, actor: this.actor, category: 'security' });
    }
  }

  // WAITING_APPROVAL for a held CI result: approved -> back to WAITING_EVENT and on to review.
  async _stepHeldResult(s, tx, ctx, note) {
    const { event: ev, approval_id: id } = s.held;
    const answer = this._commitApproval(this.store.readApproval(id), ev);
    if (answer === 'denied') {
      Object.assign(s, { held: null, next_safe_action: `${NEEDS_HUMAN}: protected-path change ${id} denied` });
      tx('BLOCKED', { event_id: ev.event_id, task_id: ev.task_id, reason: `owner denied protected-path change ${id}` });
      return undefined;
    }
    if (answer !== 'approved') {
      ctx.result = { progressed: false, reason: 'awaiting_approval' };
      return undefined;
    }
    Object.assign(s, { held: null, protected_approved: { sha: ev.sha, approval_id: id }, current_owner: 'planner', awaiting: 'ci' });
    tx('WAITING_EVENT', { event_id: ev.event_id, task_id: ev.task_id, reason: `owner approved protected-path change ${id}` });
    return this._onCiResult(s, tx, ctx, note, ev);
  }

  // Planner evaluates evidence (spec §4.6). Only an exact { verdict: 'ACCEPT' } accepts.
  async _plannerReview(ev) {
    if (typeof this.planner.review !== 'function') return 'planner has no review()';
    let out;
    try {
      out = await this.planner.review(Object.freeze(clone({ task_id: ev.task_id, sha: ev.sha, ci_status: ev.status, evidence_refs: ev.evidence_refs || [] })));
    } catch (err) {
      if (err instanceof AgentHaltError) throw err; // spend/loop/output halts stop the loop, not retry it
      return `review threw: ${err.message}`;
    }
    if (isPlainObject(out) && out.verdict === 'ACCEPT') return null;
    const reason = isPlainObject(out) && typeof out.reason === 'string' && out.reason ? ` (${out.reason.slice(0, 200)})` : '';
    return `verdict ${isPlainObject(out) ? String(out.verdict) : 'missing'}${reason}`;
  }

  _completeTask(s, tx, ev, reason) {
    s.completed_tasks.push(ev.task_id);
    Object.assign(s, {
      last_verified_sha: ev.sha, expected_sha: null, failure_count: 0, awaiting: null, pending_ci_sha: null, last_failure: null, held: null, protected_approved: null,
      current_task_id: null, current_task: null, current_owner: 'planner', next_safe_action: 'plan next task',
    });
    tx('RUNNING', { event_id: ev.event_id, task_id: ev.task_id, reason });
  }

  // Failure path + circuit breaker.
  _fail(s, tx, ctx, note, ev, errors) {
    s.failure_count += 1;
    Object.assign(s, { awaiting: null, pending_ci_sha: null, held: null, protected_approved: null, last_failure: { task_id: ev.task_id, event_id: ev.event_id, errors: [...errors] } });
    tx('FAILED', { event_id: ev.event_id, task_id: ev.task_id, reason: `evidence rejected: ${errors.join('; ')}` });
    if (s.failure_count >= this.breakerThreshold) {
      this._escalate(s, tx, ctx, note, {
        tag: 'breaker', kind: 'circuit_breaker', task_id: ev.task_id, event_id: ev.event_id,
        reason: `${s.failure_count} consecutive failures (threshold ${this.breakerThreshold})`,
        errors, headline: 'circuit breaker tripped',
      });
    }
  }

  // An agent adapter refused to continue (spend/rate limit, loop, invalid output): fail closed.
  // A detected loop also trips the circuit breaker (failure_count raised to the threshold).
  _halt(s, tx, ctx, note, err, { task_id, event_id = null, role }) {
    if (err.kind === 'loop_detected') s.failure_count = Math.max(s.failure_count + 1, this.breakerThreshold);
    Object.assign(s, { awaiting: null, pending_ci_sha: null });
    this._escalate(s, tx, ctx, note, {
      tag: err.kind === 'loop_detected' ? 'loop' : err.kind === 'spend_guard' ? 'spend' : 'agent',
      kind: err.kind, task_id, event_id,
      reason: `${role} halted: ${err.code}: ${err.message}`,
      errors: [err.message], headline: `${role} halted (${err.code})`, code: err.code,
    });
  }

  _escalate(s, tx, ctx, note, { tag, kind, task_id, event_id, reason, errors, headline, code }) {
    const escalation = {
      escalation_id: `${task_id || 'planner'}.${tag}.${s.version + 1}`,
      task_id, kind, ...(code ? { code } : {}),
      reason, last_errors: errors, last_event_id: event_id,
      created_at: this.now(), status: 'open', assigned_to: 'human',
    };
    s.next_safe_action = `${NEEDS_HUMAN}: ${headline}, see escalations/${escalation.escalation_id}.json`;
    tx('BLOCKED', { event_id, task_id, reason });
    note({ kind: 'escalation', event_id, task_id, actor: this.actor, escalation_id: escalation.escalation_id });
    ctx.afterCommit.push(() => this.store.writeEscalation(escalation));
  }
}

module.exports = { ControlPlane, approvalIdFor, NEEDS_HUMAN };
