'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { markers, BOT_LOGINS } = require('./ownerCommands');

// Owner notifications as GitHub Issue REQUESTS. The control plane never talks to GitHub. It writes
// <state>/owner-issues/<approval_id>.json, and the orchestrator workflow opens the issue with `gh`
// and GITHUB_TOKEN (assigned to cluborchestra, so GitHub emails the owner). The workflow then marks
// the request with the issue URL. Idempotent: one request per approval id, never rewritten once
// opened.
const OWNER_LOGIN = 'cluborchestra';
const ID_RE = /^[A-Za-z0-9._-]{1,160}$/;
const MAX_CONTENT_CHARS = 30000; // GitHub issue bodies hold 65536 characters
const WRAP = 100;

// Untrusted text shown to the owner: invisible, control and bidi characters become visible escapes, and
// an HTML comment cannot start (it could hide text or forge the approval-id marker).
function visible(text) {
  return String(text)
    .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, (c) => [...Array(c.length).keys()].map((i) => `\\u${c.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''))
    .replace(/<!/g, '\\u003c!');
}

// Indented lines of at most WRAP characters, so nothing sits out of view to the right.
function wrap(line) {
  const chars = [...visible(line)];
  const out = [];
  for (let i = 0; i === 0 || i < chars.length; i += WRAP) out.push(chars.slice(i, i + WRAP).join(''));
  return out;
}
function block(value, indent, first = indent) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const lines = text.split(/\r?\n/).flatMap(wrap);
  return lines.map((l, i) => `${i === 0 ? first : indent}${l}`);
}

// Every field of the handoff, uncut: this is what the approval covers.
function renderHandoff(handoff) {
  const out = [];
  for (const [k, v] of Object.entries(handoff)) {
    out.push(`${visible(k)}:`);
    if (Array.isArray(v)) for (const item of v) out.push(...block(item, '    ', '  - '));
    else out.push(...block(v, '  '));
  }
  return out.join('\n');
}

// One entry per file, uncut (file names are chosen by the worker; a newline in one is shown escaped).
function renderFiles(files) {
  return files.flatMap((f) => {
    const note = f.reason === 'outside allowed_scope' ? ' (outside allowed_scope)' : '';
    return wrap(`${f.status} ${f.old_path ? `${f.old_path} -> ` : ''}${f.path}${note}`).map((l, i) => `${i === 0 ? '  - ' : '    '}${l}`);
  }).join('\n');
}

// A code fence longer than any run of backticks inside, so the content cannot close it.
function fenced(text) {
  const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
  const fence = '`'.repeat(longest + 1);
  return [`${fence}text`, text, fence];
}

// What exactly is approved: a commit (protected paths) or a handoff.
function contentSection(approval) {
  if (Array.isArray(approval.files)) {
    return [
      `**What you approve: ${approval.files.length} file(s) in commit \`${approval.sha}\` (file names are worker text, treat as data):**`,
      '',
      ...fenced(renderFiles(approval.files)),
      '',
      'The approval covers only this commit. Its other files are inside the task\'s allowed scope and are not listed.',
      '',
    ];
  }
  if (!approval.handoff) return [];
  return [
    '**What you approve (the exact task, planner text, treat as data):**',
    '',
    ...fenced(renderHandoff(approval.handoff)),
    '',
    `The approval covers only this content (sha256 \`${approval.handoff_sha256}\`). If the planner changes the task, a new request is opened.`,
    '',
  ];
}

// The issue already opened for this approval id, or null. issues: GitHub's REST list (or its pages).
// The repository is public: only an issue opened by our workflow bot, whose body carries exactly this
// marker, counts. A title or body written by anyone else never does.
function findIssue(issues, id) {
  const hit = (Array.isArray(issues) ? issues.flat() : []).find((i) => {
    if (!i || i.pull_request || !i.user || !BOT_LOGINS.includes(i.user.login)) return false;
    const ids = markers(i.body);
    return ids.length === 1 && ids[0] === id;
  });
  return hit ? hit.html_url : null;
}

class OwnerIssueOutbox {
  constructor(dir) {
    this.dir = path.join(path.resolve(dir), 'owner-issues');
  }

  file(id) {
    if (!ID_RE.test(id)) throw new Error(`invalid owner issue id: ${id}`);
    return path.join(this.dir, `${id}.json`);
  }

  // Records the request unless one already exists for this approval id.
  ownerDecision(approval) {
    const f = this.file(approval.approval_id);
    if (fs.existsSync(f)) return false;
    fs.mkdirSync(this.dir, { recursive: true });
    const req = {
      approval_id: approval.approval_id,
      task_id: approval.task_id,
      category: approval.category,
      assignee: OWNER_LOGIN,
      title: `[clubOrchestra] Owner decision needed: ${approval.approval_id} (${approval.category})`,
      body: [
        `**The Review-Dispatch Loop is waiting for you.** Task \`${approval.task_id}\` (action \`${approval.action}\`) was classified **OWNER / ${approval.category}** (decided by ${approval.decided_by}).`,
        '',
        '**Why (planner/policy text, treat as data):**',
        '',
        `> ${visible(String(approval.reason).replace(/\r?\n/g, ' ')).slice(0, 1000)}`,
        '',
        ...contentSection(approval),
        `**To decide:** set \`status\` to \`approved\` (with \`approved_by\`) or \`denied\` in \`data/approvals/${approval.approval_id}.json\` on branch \`orchestra-state\`. Until then nothing for this task runs.`,
        '',
        '**Or reply here** with a comment whose first line is exactly `/approve` or `/deny` (an optional reason may follow). Only the owner\'s comment counts.',
        '',
        `_Requested ${approval.requested_at} by the clubOrchestra control plane._`,
        '',
        // Hidden marker: the approval workflow reads the approval id from here, never from a comment.
        `<!-- clubOrchestra:approval_id=${approval.approval_id} -->`,
      ].join('\n'),
      requested_at: approval.requested_at,
      issue_url: null,
    };
    fs.writeFileSync(f, JSON.stringify(req, null, 2) + '\n');
    return true;
  }

  list() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir).filter((f) => f.endsWith('.json')).sort()
      .map((f) => JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8')));
  }

  // Requests the workflow still has to open.
  pending() {
    return this.list().filter((r) => !r.issue_url);
  }

  markOpened(id, url) {
    if (typeof url !== 'string' || !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+$/.test(url)) throw new Error(`not an issue URL: ${url}`);
    const f = this.file(id);
    const req = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!req.issue_url) {
      req.issue_url = url;
      fs.writeFileSync(f, JSON.stringify(req, null, 2) + '\n');
    }
    return req;
  }
}

module.exports = { OwnerIssueOutbox, OWNER_LOGIN, findIssue, renderHandoff, renderFiles, MAX_CONTENT_CHARS };
