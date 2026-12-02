#!/usr/bin/env node
/**
 * Stage-2 prepass over data/pipeline.md (fork-local, ops/). Zero token, read-only.
 *
 * Run once at the start of a stage-2 run, before any JD is read by an agent.
 * For every pending row it answers two questions that need no judgment:
 *
 *   1. Is this posting already known?  (dedup)
 *      Against the tracker, through precheck-duplicate.mjs's own matchers
 *      (same URL / another spelling of it, same req at the same company, same
 *      company + same title), plus what precheck-duplicate cannot see: the same
 *      posting ID on another host (joinbytedance.com vs jobs.bytedance.com,
 *      a metacareers job_id quoted in a note). Also against the other rows of
 *      this same batch (a LinkedIn listing and the ATS listing of one job).
 *        DUP     url / posting-id / req match: the same posting. Skip it.
 *        LIKELY  same company, same title: almost always the same req; compare
 *                the location cell before skipping (one company can run two
 *                reqs with one title in two cities).
 *        SEEN    data/discard.log already holds a decision on this posting (same
 *                URL or posting ID): a triaged-out job never reaches the
 *                tracker, so a re-listing would otherwise be judged again.
 *                Reuse that decision unless the log line says RESCUED.
 *        MAYBE   similar title or parent organisation: informational only.
 *
 *   2. Does the cached JD state a hard blocker?  (clearance, citizenship,
 *      no sponsorship, export control, DL-framework expertise)
 *      Reads the `jd: local:jds/stage1/<file>` cache stage 1 wrote and prints
 *      the sentence that triggered, so the agent confirms one sentence against
 *      modes/_custom.md → Hard blockers instead of reading the whole JD.
 *      A sentence that also says "preferred / a plus / desired" is printed as
 *      `soft`: that is not a blocker, the row goes to triage as usual. So is an
 *      EAR / export-licence condition without ITAR or a U.S.-person requirement
 *      (the user's rule, 2026-11-30): the report names it under risks.
 *      Also a hard blocker (the user's rule, 2026-12-01): a required "strong / deep
 *      experience" in developing or using deep-learning frameworks (PyTorch, JAX,
 *      TensorFlow, ONNX) or inference engines (vLLM, SGLang, MLC). Quoted as `soft`
 *      when the clause sits under a Preferred / Nice-to-have / Ways-to-stand-out heading.
 *      Years and Staff+ titles are deliberately NOT checked here: the Staff+
 *      rule has a fresh-PhD exception that needs a reader.
 *
 * Measured against the real data on 2026-11-30 (jds/stage1 cache × discard.log
 * × reports): see the commit that added this file.
 *
 * Nothing here decides or writes. The agent acts on the output (discard.log
 * line, `[x]` row) as modes/_custom.md → Pipeline Rules says.
 *
 * Usage:
 *   node ops/stage2-prepass.mjs [--pipeline FILE] [--input FILE] [--include-held] [--json]
 *
 *   --pipeline FILE  pipeline file (default: {data root}/data/pipeline.md)
 *   --input FILE     check these rows instead of the pipeline's Pending ones:
 *                    one `url | company | title [| note: …]` per line (WebSearch
 *                    hits). Untrusted text goes through a file, never argv.
 *   --include-held   also check `- [!]` rows
 *   --json           machine-readable output
 */

import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { getCareerOpsRoot, resolveTrackerPath } from '../path-resolver.mjs';
import { findDuplicateCandidates, loadTrackerRows, companyRelation, stripLocationSuffix } from '../precheck-duplicate.mjs';
import { canonicalJobKey, normalizeUrl } from '../url-key.mjs';
import { titleIdentityKey } from '../detect-reposts.mjs';
import { flagValue, validateFlags } from '../lib/cli-flags.mjs';
import { isMainModule } from '../lib/is-main-module.mjs';

// ── pipeline rows ─────────────────────────────────────────────────────────────

/** Line range of a `## Heading` section: [start (heading line), end (exclusive)]. */
function sectionRange(lines, heading) {
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^## /.test(lines[i])) { end = i; break; }
  }
  return [start, end];
}

/** One `url | company | title | …` row (the `- [ ] ` prefix already removed). */
export function parseRowCells(body, line = 0) {
  const cells = String(body).split('|').map((c) => c.trim());
  const url = (cells[0] || '').split(/\s/)[0];
  const note = cells.slice(3).join(' | ');
  const jd = /\bjd: local:(\S+?\.md)\b/.exec(body);
  // A held `[!]` row carries its hold reason in the title cell after " — ".
  const title = (cells[2] || '').split(' — ')[0].trim();
  return {
    line, url, company: cells[1] || '', title,
    rest: note,
    jdPath: jd ? jd[1] : null,
    jdUnread: /\bjd: unread\b/.test(body),
  };
}

/** Pending rows of pipeline.md (`- [ ]`, plus `- [!]` with includeHeld). */
export function pendingRows(text, { includeHeld = false } = {}) {
  const lines = String(text ?? '').split('\n');
  const range = sectionRange(lines, 'Pending');
  if (!range) return [];
  const re = includeHeld ? /^- \[[ !]\] (.*)$/ : /^- \[ \] (.*)$/;
  const out = [];
  for (let i = range[0] + 1; i < range[1]; i++) {
    const m = re.exec(lines[i]);
    if (m && /^https?:\/\//i.test(m[1])) out.push(parseRowCells(m[1], i + 1));
  }
  return out;
}

/** Rows of an --input file: `url | company | title [| …]`, optionally with a `- [ ] ` prefix. */
export function inputRows(text) {
  return String(text ?? '').split('\n').map((l, i) => [l.replace(/^- \[[ !x]\] /, '').trim(), i + 1])
    .filter(([l]) => /^https?:\/\//i.test(l))
    .map(([l, n]) => parseRowCells(l, n));
}

// ── posting IDs ───────────────────────────────────────────────────────────────

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
// A req code: 1-4 letters then 5+ digits (JR2029912, R0010426, REQ-12345).
const REQ_CODE_RE = /^([A-Z]{1,4})-?(\d{5,})$/i;
const NUM_RE = /^\d{7,}$/;

function idTokens(text) {
  const s = String(text ?? '');
  const ids = new Set();
  for (const u of s.match(UUID_RE) || []) ids.add(u.toLowerCase());
  for (const tok of s.replace(UUID_RE, ' ').split(/[^A-Za-z0-9-]+|(?<=\d)-|-(?=\d{1,4}\b)/)) {
    if (!tok) continue;
    if (NUM_RE.test(tok)) { ids.add(tok); continue; }
    const m = REQ_CODE_RE.exec(tok);
    if (m && !/^\d+$/.test(tok)) ids.add(`${m[1].toUpperCase()}${m[2]}`);
  }
  return ids;
}

// Query parameters that name the posting. Others (ADP `cid`, `ccId`, `domain`,
// tracking tags) name the board or the visit and are shared by every job on it.
const POSTING_PARAM_RE = /(job|jid|req|posting|position|opening|vacancy|^id$|_id$)/i;

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Posting IDs in a URL: long numbers, UUIDs and req codes from its path and posting-named query params. */
export function postingIds(url) {
  let u;
  try { u = new URL(String(url)); } catch { return new Set(); }
  const params = [...u.searchParams].filter(([k]) => POSTING_PARAM_RE.test(k)).map(([, v]) => v);
  return idTokens(`${safeDecode(u.pathname)} ${params.join(' ')}`);
}

/**
 * Strong IDs quoted in a free-text note (tracker Notes cell). Req codes and
 * short numbers are left out: a note names sibling reqs ("distinct from
 * JR2016209", "sibling of #9406 JR2028085") as often as its own.
 */
export function noteIds(text) {
  return new Set([...idTokens(text)].filter(isStrongId));
}

/**
 * Strong ID: identifies one posting whatever the company cell says (a UUID, or
 * a 9+ digit number). A short number or a req code only counts at the same or a
 * parent company: R0010426 is a different job at every Workday tenant.
 */
export function isStrongId(id) {
  return id.includes('-') ? id.length === 36 : /^\d{9,}$/.test(id);
}

// ── dedup ─────────────────────────────────────────────────────────────────────

const LEVEL = { url: 'DUP', req: 'DUP', 'posting-id': 'DUP', 'same-title': 'LIKELY', 'parent-org': 'MAYBE', 'similar-title': 'MAYBE' };
const RANK = { DUP: 1, LIKELY: 2, SEEN: 2, MAYBE: 3 };

/**
 * data/discard.log indexed by posting: canonical URL and strong posting IDs.
 * A triaged-out posting never reaches the tracker, so this is the only record
 * that a re-listing under another URL was already judged. Latest line wins.
 * @returns {Map<string, {date, url, reason}>}
 */
export function indexDiscardLog(text) {
  const byKey = new Map();
  for (const line of String(text ?? '').split('\n')) {
    const f = line.split('\t');
    if (f.length < 3) continue;
    const [ts, url] = f.length >= 4 && !/^https?:/.test(f[1]) ? [f[0], f[2]] : [f[0], f[1]];
    const reason = f.slice(f.indexOf(url) + 1).join(' ').trim();
    if (!/^https?:\/\//.test(url || '')) continue;
    const entry = { date: String(ts).slice(0, 10), url: url.trim(), reason };
    const job = canonicalJobKey(url) || normalizeUrl(url);
    if (job) byKey.set(`u:${job}`, entry);
    for (const id of postingIds(url)) if (isStrongId(id)) byKey.set(`i:${id}`, entry);
  }
  return byKey;
}

/** The latest discard.log decision on this posting, or null. */
export function discardMatch(row, byKey) {
  if (!byKey?.size) return null;
  const job = canonicalJobKey(row.url) || normalizeUrl(row.url);
  const hit = (job && byKey.get(`u:${job}`))
    || [...postingIds(row.url)].filter(isStrongId).map((id) => byKey.get(`i:${id}`)).find(Boolean);
  return hit ? { ...hit, reason: hit.reason.length > 160 ? `${hit.reason.slice(0, 160)}…` : hit.reason } : null;
}

/**
 * Tracker rows indexed by posting ID (from the URL cell and the Notes cell).
 * An ID shared by rows with different titles names a board, not a posting, and
 * is dropped from the index.
 */
export function indexTrackerIds(rows) {
  const byId = new Map();
  for (const row of rows) {
    for (const id of new Set([...postingIds(row.url), ...noteIds(row.notes)])) {
      if (!byId.has(id)) byId.set(id, []);
      byId.get(id).push(row);
    }
  }
  for (const [id, list] of byId) {
    const titles = new Set(list.map((r) => titleIdentityKey(stripLocationSuffix(r.role || ''))));
    if (titles.size > 1) byId.delete(id);
  }
  return byId;
}

/**
 * Tracker matches for one pipeline row, strongest first.
 * @returns {{level, reason, num, company, role, status, date, detail}[]}
 */
export function trackerMatches(row, trackerRows, byId = indexTrackerIds(trackerRows)) {
  const out = new Map();
  const add = (r, reason, detail) => {
    const prev = out.get(r.num);
    if (prev && RANK[prev.level] <= RANK[LEVEL[reason]]) return;
    out.set(r.num, { level: LEVEL[reason], reason, num: r.num, company: r.company, role: r.role, status: r.status, date: r.date, detail });
  };
  for (const id of postingIds(row.url)) {
    for (const r of byId.get(id) || []) {
      if (isStrongId(id) || companyRelation(row.company, r.company)) add(r, 'posting-id', `same posting id ${id}`);
    }
  }
  for (const c of findDuplicateCandidates(trackerRows, { company: row.company, title: row.title, url: row.url })) {
    add(c, c.reason, c.detail);
  }
  return [...out.values()].sort((a, b) => RANK[a.level] - RANK[b.level] || String(b.date).localeCompare(String(a.date)));
}

/** Matches among the batch itself: a later row that repeats an earlier one. */
export function batchMatches(rows) {
  const seen = [];
  const res = new Map();
  for (const row of rows) {
    const job = canonicalJobKey(row.url) || normalizeUrl(row.url);
    const ids = [...postingIds(row.url)];
    const tkey = row.title ? titleIdentityKey(stripLocationSuffix(row.title)) : '';
    for (const prev of seen) {
      const rel = companyRelation(row.company, prev.row.company);
      let reason = null;
      if (job && job === prev.job) reason = 'url';
      else if (ids.some((id) => prev.ids.includes(id) && (isStrongId(id) || rel))) reason = 'posting-id';
      else if (rel === 'same' && tkey && tkey === prev.tkey) reason = 'same-title';
      if (reason) { res.set(row, { level: LEVEL[reason], reason, line: prev.row.line, url: prev.row.url }); break; }
    }
    seen.push({ row, job, ids, tkey });
  }
  return res;
}

// ── hard-blocker sentences ────────────────────────────────────────────────────

// Soft wording near a match: the clause is a preference, not a requirement.
// Checked only in a short window around the match (cached JDs are often one
// run-on line, and "Bonus eligible" three clauses earlier is not a preference).
const SOFT_BEFORE_RE = /\b(prefer(red|ably)?|nice[- ]to[- ]have|desired|desirable|bonus points|a plus)\b/i;
const SOFT_AFTER_RE = /^[^.;]{0,100}?\b(is |are |would be |a )?(a plus|preferred(?! qualifications)|desired|nice[- ]to[- ]have|is a bonus|advantageous|helpful)\b/i;
const EEO_RE = /\b(without regard|regardless of|regard to|discriminat\w*|equal (employment )?opportunity|protected (veteran|class|characteristic)|E-?Verify|I-9|national origin)\b/i;
// Text ABOUT the requirement rather than the requirement: an evaluator's note,
// a "not mentioned" remark, or an application-form question.
const META_RE = /\b(no (mention|language|statement)s?|mentioned|not stated|not found|in the posting|posting text|silent on|either way|does not (explicitly )?state|neutral|not required|will you|do you|are you)\b/i;

// Section headings: a clause under "Preferred Qualifications" / "Nice to have" /
// "Ways to stand out" is soft, one under "Minimum Qualifications" / "What we need
// to see" is required. The later heading wins; only `sectionAware` rules use it.
const SOFT_HEAD_RE = /\b(preferred|nice[- ]to[- ]have|bonus|desired|ways to stand out|extra credit)\b/gi;
const HARD_HEAD_RE = /\b(minimum|basic|required|what we need to see|requirements|what you(?:'ll| will) bring|(?<!preferred |desired |bonus )qualifications)\b/gi;

/** `soft` | `hard` | null: which kind of heading comes last in `text`. */
function lastHeading(text) {
  const last = (re) => { let i = -1; for (const m of text.matchAll(re)) i = m.index; return i; };
  const soft = last(SOFT_HEAD_RE);
  const hard = last(HARD_HEAD_RE);
  return soft < 0 && hard < 0 ? null : soft > hard ? 'soft' : 'hard';
}

/** Each category: `hit` must match; `not` vetoes and `need` must match in a window around it; without `softUnless` in that window the quote is soft. */
export const BLOCKER_RULES = [
  {
    kind: 'clearance',
    hit: /\b(TS\/SCI|top[- ]secret|secret (security )?clearance|(TS|secret|top secret) (security )?clearance|security clearance|clearance (is |will be )?required|active (secret |ts )?clearance|(DOE|DoD) [QL]\b|\bQ[- ](level|clearance)|\bL[- ]clearance|public trust|polygraph|w\/ ?poly\b)/i,
    not: /\b(no|not|without|doesn'?t|does not)\b[^.]{0,30}\b(clearance|polygraph)\b|clearance( required)?\s*:\s*(none|n\/a|no|not required)|polygraph protection act/i,
  },
  {
    kind: 'citizenship',
    hit: /\b(U\.?S\.?|United States|American) citizen(s|ship)?\b|\b(sole|dual) (U\.?S\.? )?citizenship\b/i,
    need: /\b(require[sd]?|requirement|must|only|eligib\w*|mandatory|necessary|need(ed)?)\b/i,
  },
  {
    kind: 'no-sponsorship',
    hit: /\bsponsor(s|ship|ships|ed|ing)?\b[^.]{0,80}\b(now or in the future|now and in the future|not (be )?(available|provided|offered|eligible|possible)|unavailable)\b|\b(not|no|unable to|cannot|can'?t|won'?t|will not|does not|do not|is not|isn'?t|without)\b[^.]{0,50}\bsponsor(s|ship|ships|ed|ing)?\b|\bauthori[sz]ed to work\b[^.]{0,120}\b(now and in the future|now or in the future|without (the need for |requiring |requiring the |current or future )?(visa |employer |employment |work )?(visa )?sponsorship)/i,
    // An export-licence clause is export control, not visa sponsorship; a
    // posting that says it sponsors is not refusing to.
    not: /\bexport\b|\bwe (do |will |can |are able to )?sponsor\b|\bsponsorship (is |may be )?available\b|(?<!not )\beligible for (visa )?sponsorship\b/i,
  },
  {
    kind: 'export-control',
    hit: /\bITAR\b|\bEAR\b|\bexport[- ](control(led)?|administration regulations|laws?|regulations?|licen[cs]e)\b/i,
    need: /\b(U\.?S\.? persons?|licen[cs]e|citizen\w*|permanent resident|authori[sz]\w*|eligib\w*|requires? access|contingent|must)\b/i,
    // modes/_custom.md → Hard blockers (2026-11-30): an EAR / export-licence
    // condition is evaluated as usual; only ITAR or a U.S.-person requirement blocks.
    softUnless: /\bITAR\b|\b(must|required to|need to) be (a )?U\.?S\.? persons?\b|\bU\.?S\.? persons? only\b|\bonly U\.?S\.? persons?\b/i,
  },
  {
    // modes/_custom.md → Hard blockers (2026-12-01): a required "strong / deep
    // experience in developing or using deep learning frameworks … or inference
    // engines and runtimes" is out of reach. Needs a strength word ("Familiarity
    // with" and "experience with at least one framework" are not it), and a
    // Preferred / Nice-to-have section makes it soft.
    kind: 'dl-framework',
    hit: /\b(?:(?:strong|deep|extensive|solid|proven|significant|in-depth|advanced|expert)\W+(?:\w+\W+){0,2}?(?:experience|expertise|background|knowledge|proficiency)|(?:expertise|mastery)\s+(?:in|of|with|on)\b)[^.;]{0,100}?\b(?:deep[- ]learning frameworks?|DL frameworks?|ML frameworks?|inference (?:engines?|runtimes?|frameworks?|libraries|servers?)|training frameworks?|PyTorch|JAX|TensorFlow|ONNX|vLLM|SGLang|MLC)\b/i,
    sectionAware: true,
  },
];

/** JD body only: what follows the `## Job Description` heading when there is one. */
export function jdBody(text) {
  const s = String(text ?? '');
  const i = s.search(/^## Job Description/m);
  return i >= 0 ? s.slice(i).replace(/^## Job Description[^\n]*\n/, '') : s;
}

/** Sentences: split on line breaks and on sentence ends followed by a capital. */
export function sentences(text) {
  return String(text ?? '').split(/\n+|(?<=[.!?;])\s+(?=[A-Z(•\-–*])/)
    .map((s) => s.replace(/\s+/g, ' ').replace(/^[\s•*\-–#>]+/, '').trim())
    .filter((s) => s.length >= 8);
}

/** A quote no longer than `max`, centred on the match when it has to be cut. */
function clip(s, index, max = 240) {
  if (s.length <= max) return s;
  const start = Math.max(0, Math.min(index - 80, s.length - max));
  return `${start > 0 ? '…' : ''}${s.slice(start, start + max)}${start + max < s.length ? '…' : ''}`;
}

/**
 * Blocker-shaped sentences of one JD, at most two per kind.
 * @returns {{kind, quote, soft}[]}
 */
export function blockerQuotes(jdText) {
  const out = [];
  const per = {};
  let section = null;
  for (const s of sentences(jdBody(jdText))) {
    // A short line with no sentence end is a heading: it sets the section for what follows.
    const heading = s.length < 80 && !/[.;]$/.test(s) ? lastHeading(s) : null;
    if (heading) section = heading;
    if (EEO_RE.test(s)) continue;
    for (const rule of BLOCKER_RULES) {
      const m = rule.hit.exec(s);
      if (!m) continue;
      const end = m.index + m[0].length;
      const win = s.slice(Math.max(0, m.index - 150), end + 150);
      if (META_RE.test(win) || rule.not?.test(win)) continue;
      if (rule.need && !rule.need.test(win)) continue;
      if ((per[rule.kind] = (per[rule.kind] || 0) + 1) > 2) continue;
      const soft = SOFT_BEFORE_RE.test(s.slice(Math.max(0, m.index - 100), m.index)) || SOFT_AFTER_RE.test(s.slice(end))
        || Boolean(rule.softUnless && !rule.softUnless.test(win))
        || Boolean(rule.sectionAware && (lastHeading(s.slice(0, m.index)) || section) === 'soft');
      out.push({ kind: rule.kind, quote: clip(s, m.index), soft });
    }
  }
  return out;
}

// ── report ────────────────────────────────────────────────────────────────────

/** Everything the prepass knows about the given rows. Pure apart from reading JD cache files. */
export function prepass(rows, trackerRows, { root = process.cwd(), readFile = (p) => readFileSync(p, 'utf8'), exists = existsSync, discardLog = '' } = {}) {
  const byId = indexTrackerIds(trackerRows || []);
  const discards = indexDiscardLog(discardLog);
  const inBatch = batchMatches(rows);
  return rows.map((row) => {
    const tracker = trackerRows ? trackerMatches(row, trackerRows, byId) : [];
    let jd = 'unread';
    let blockers = [];
    if (row.jdPath) {
      const p = path.resolve(root, row.jdPath);
      if (p.startsWith(path.resolve(root) + path.sep) && exists(p)) {
        jd = 'local';
        blockers = blockerQuotes(readFile(p));
      } else {
        jd = 'missing';
      }
    }
    const top = tracker[0]?.level;
    const batch = inBatch.get(row) || null;
    const seen = discardMatch(row, discards);
    const dup = top === 'DUP' || batch?.level === 'DUP' ? 'DUP'
      : top === 'LIKELY' || batch?.level === 'LIKELY' ? 'LIKELY'
        : seen ? 'SEEN' : top === 'MAYBE' ? 'MAYBE' : null;
    const hard = blockers.filter((b) => !b.soft);
    const action = dup === 'DUP' ? 'skip-duplicate'
      : dup === 'LIKELY' || dup === 'SEEN' ? 'check-duplicate'
        : hard.length ? 'confirm-blocker'
          : jd === 'local' ? 'triage' : 'fetch-jd';
    return { ...row, action, dup, tracker: tracker.slice(0, 3), batch, discarded: seen, jd, blockers };
  });
}

const ACTION_ORDER = ['skip-duplicate', 'check-duplicate', 'confirm-blocker', 'triage', 'fetch-jd'];

export function formatText(results) {
  const lines = [];
  const counts = Object.fromEntries(ACTION_ORDER.map((a) => [a, 0]));
  for (const r of results) counts[r.action]++;
  lines.push(`stage2-prepass: ${results.length} rows — ${ACTION_ORDER.map((a) => `${a} ${counts[a]}`).join(', ')}`);
  for (const action of ACTION_ORDER) {
    const group = results.filter((r) => r.action === action);
    if (!group.length) continue;
    lines.push('', `## ${action} (${group.length})`);
    for (const r of group) {
      lines.push(`L${r.line} ${r.url} | ${r.company} | ${r.title} | jd:${r.jd}${r.jdPath ? ` ${r.jdPath}` : ''}`);
      for (const t of r.tracker) {
        lines.push(`    ${t.level} tracker #${t.num} ${t.status} ${t.date} — ${t.detail} — ${t.company} | ${t.role}`);
      }
      if (r.discarded) lines.push(`    SEEN discard.log ${r.discarded.date} — ${r.discarded.reason}`);
      if (r.batch) lines.push(`    ${r.batch.level} batch L${r.batch.line} — ${r.batch.reason} — ${r.batch.url}`);
      for (const b of r.blockers) lines.push(`    ${b.soft ? 'soft ' : ''}${b.kind}: "${b.quote}"`);
    }
  }
  return lines.join('\n');
}

// ── CLI ───────────────────────────────────────────────────────────────────────

const KNOWN_FLAGS = ['--pipeline', '--input', '--include-held', '--json', '--help', '-h'];
const VALUE_FLAGS = ['--pipeline', '--input'];
const USAGE = `Usage:
  node ops/stage2-prepass.mjs [--pipeline FILE] [--input FILE] [--include-held] [--json]

Zero-token, read-only stage-2 prepass: flags pending rows that duplicate a
tracker row or another row of the batch, and quotes hard-blocker sentences
(clearance, citizenship, no sponsorship, export control, deep-learning framework /
inference-engine expertise) from the stage-1 JD cache. Writes nothing.`;

if (isMainModule(import.meta.url)) {
  const args = process.argv.slice(2);
  validateFlags(args, KNOWN_FLAGS, USAGE, { valueFlags: VALUE_FLAGS, requireOperand: true });
  const root = getCareerOpsRoot();
  const input = flagValue(args, '--input');
  const pipelinePath = flagValue(args, '--pipeline') || path.join(root, 'data', 'pipeline.md');
  const source = input || pipelinePath;
  if (!existsSync(source)) {
    console.error(`stage2-prepass: ${source} not found.`);
    process.exit(1);
  }
  const text = readFileSync(source, 'utf8');
  const rows = input ? inputRows(text) : pendingRows(text, { includeHeld: args.includes('--include-held') });
  const trackerRows = loadTrackerRows(resolveTrackerPath(root));
  const discardPath = path.join(root, 'data', 'discard.log');
  const discardLog = existsSync(discardPath) ? readFileSync(discardPath, 'utf8') : '';
  const results = prepass(rows, trackerRows, { root, discardLog });
  if (args.includes('--json')) console.log(JSON.stringify({ tracker: Boolean(trackerRows), results }, null, 2));
  else console.log(formatText(results));
  process.exit(0);
}
