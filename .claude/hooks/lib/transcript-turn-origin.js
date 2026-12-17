// HiveMind — typed-turn proof for authorization captures.
// .claude/hooks/lib/transcript-turn-origin.js
//
// Decides, from the Claude Code transcript, whether the turn with a given promptId
// was TYPED by the owner. ALLOWLIST: only `origin.kind === "human"` is typed
// (slash commands included). A row without `origin` (scheduled/loop wakeup, sdk)
// is NOT typed. A deny-list on origin.kind would pass the scheduled wakeup.
//
// MEASURED (CC 2.1.341-2.1.349): typed turn -> origin {kind:"human"}; task-notification
// -> origin.kind other; peer / auto-continuation -> origin.kind other, isMeta;
// scheduled/loop wakeup and sdk -> no origin key at all.
//
// Streams the file line by line (transcripts reach tens of MB). Returns field-level
// facts only; transcript content is never returned.

'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const readline = require('node:readline');
const os = require('node:os');
const path = require('node:path');

const V = Object.freeze({
  TYPED: 'typed',
  NOT_TYPED: 'not_typed',
  NOT_FOUND: 'not_found',
  NO_PROMPT_ID: 'no_prompt_id',
  UNREADABLE: 'unreadable',
});

// Printed origin_kind is clamped to this enum (anything else prints "unknown"): the transcript is
// data, so the output never echoes a free-form string from it.
const KNOWN_KINDS = new Set(['human', 'task-notification', 'peer', 'auto-continuation']);
const clampKind = (k) => (k === null ? null : KNOWN_KINDS.has(k) ? k : 'unknown');
const KNOWN_TURNS = new Set(['human', 'scheduled', 'sdk', 'system']);
const clampTurn = (t) => (typeof t === 'string' ? (KNOWN_TURNS.has(t) ? t : 'unknown') : null);
const sha256 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');

// Representations of the text the hook hashed (hook prompt), per MEASURED row shapes:
//  - plain typed turn: message.content is the string itself.
//  - image+text turn: content is a list of blocks; the typed words are the text block(s) (the image is a
//    separate block). Accepted: the text blocks joined by newline, or any single text block.
//  - slash command: content is `<command-message>..</command-message><command-name>/x</command-name>
//    [<command-args>..</command-args>]`; the owner typed `/x` or `/x args`, which is what the hook saw.
// Each candidate is also tried trimmed. Anything else yields no candidate -> not typed (fail closed).
function rowTexts(row) {
  const c = row.message && row.message.content;
  const out = [];
  if (typeof c === 'string') {
    out.push(c);
    const name = /<command-name>([^<]*)<\/command-name>/.exec(c);
    if (name && /^\/\S+$/.test(name[1].trim()) && c.includes('<command-message>')) {
      const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(c);
      const a = args ? args[1].trim() : '';
      out.push(a ? `${name[1].trim()} ${a}` : name[1].trim());
    }
  } else if (Array.isArray(c)) {
    const texts = c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text);
    if (texts.length) out.push(texts.join('\n'), ...texts);
  }
  return out;
}

// The transcript is a local file: only a regular file under the Claude projects dir, size-capped, opened
// without following a symlink and without blocking on a FIFO. Any failure -> null (caller says not_typed).
const MAX_BYTES = Number(process.env.HIVEMIND_AUTHZ_MAX_TRANSCRIPT_BYTES) || 256 * 1024 * 1024;
function allowedRoot() {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.hivemind', '.claude');
  return fs.realpathSync(path.join(base, 'projects'));
}
function openSafe(p) {
  const root = allowedRoot();
  const l = fs.lstatSync(p);
  if (l.isSymbolicLink() || !l.isFile()) return null;
  const real = fs.realpathSync(p);
  if (real !== root && !real.startsWith(root + path.sep)) return null;
  const fd = fs.openSync(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) { fs.closeSync(fd); return null; }
  } catch (e) { fs.closeSync(fd); throw e; }
  return fd;
}

const NOT_TYPED_IO = { verdict: V.NOT_TYPED, origin_kind: null, reason: 'transcript path rejected or not readable' };

async function turnOrigin(transcriptPath, promptId, promptSha256, notBefore) {
  if (typeof promptId !== 'string' || !promptId) return { verdict: V.NO_PROMPT_ID, reason: 'capture has no prompt_id' };
  if (typeof promptSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(promptSha256)) return { verdict: V.NOT_TYPED, origin_kind: null, reason: 'capture has no prompt_sha256 to bind it to the turn' };
  const nb = Date.parse(notBefore);
  if (typeof notBefore !== 'string' || !Number.isFinite(nb)) return { verdict: V.NOT_TYPED, origin_kind: null, reason: 'no valid --not-before (the request created_at)' };
  if (typeof transcriptPath !== 'string' || !transcriptPath) return NOT_TYPED_IO;
  let stream;
  try {
    const fd = openSafe(transcriptPath);
    if (fd === null) return NOT_TYPED_IO;
    stream = fs.createReadStream(null, { fd, encoding: 'utf8', autoClose: true });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    const kinds = []; // origin.kind of each matching user row; null = origin absent
    const turnOrigins = [];
    const hashes = []; // sha256 of each human row's candidate texts that is not older than notBefore
    let malformed = false;
    let tooOld = false;
    for await (const line of rl) {
      if (!line.includes(promptId)) continue; // cheap prefilter before JSON.parse
      let row;
      try { row = JSON.parse(line); } catch { malformed = true; continue; } // a torn row carrying this id: fail closed
      if (!row || row.type !== 'user' || row.promptId !== promptId) continue;
      if (row.isSidechain === true) continue; // subagent rows are never the owner
      if (row.toolUseResult !== undefined) continue; // tool results ride the same promptId
      const o = row.origin;
      kinds.push(o && typeof o === 'object' && typeof o.kind === 'string' ? o.kind : null);
      if (kinds[kinds.length - 1] === 'human') {
        const ts = Date.parse(row.timestamp);
        if (!Number.isFinite(ts) || ts < nb) tooOld = true; // an old turn re-posted (or no timestamp)
        else for (const t of rowTexts(row)) hashes.push(sha256(t), sha256(t.trim()));
      }
      if (typeof row.turnOrigin === 'string') turnOrigins.push(row.turnOrigin);
    }
    const j = judge(kinds, turnOrigins);
    if (j.verdict !== V.TYPED) return j;
    const nt = (reason) => ({ verdict: V.NOT_TYPED, origin_kind: 'human', turn_origin: j.turn_origin, reason });
    if (malformed) return nt('a row carrying this prompt_id is malformed');
    if (tooOld) return nt('the turn is older than the request (--not-before)');
    if (!hashes.includes(promptSha256.toLowerCase())) return nt('capture text is not this turn\'s text (replayed prompt_id)');
    return j;
  } catch {
    return NOT_TYPED_IO;
  } finally {
    if (stream) stream.destroy();
  }
}

function judge(kinds, turnOrigins) {
  if (kinds.length === 0) return { verdict: V.NOT_FOUND, reason: 'no user row for this prompt_id' };
  // Any row that is not human (or has no origin) while another says human is contradictory: fail closed.
  if (kinds.every((k) => k === 'human')) return { verdict: V.TYPED, origin_kind: 'human', turn_origin: clampTurn(turnOrigins[0]) };
  const bad = kinds.find((k) => k !== 'human');
  return {
    verdict: V.NOT_TYPED,
    origin_kind: clampKind(bad),
    turn_origin: clampTurn(turnOrigins[0]),
    reason: bad === null ? 'row has no origin' : 'origin.kind is not human',
  };
}

module.exports = { turnOrigin, judge, VERDICTS: V };
