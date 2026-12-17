// HiveMind — owner-authorization capture — UserPromptSubmit hook (capture-only)
// user-prompt-submit.authorization-capture.js
//
// Triggered by: UserPromptSubmit (see .claude/settings.json). The event also fires on
// harness-injected turns (task-notification, cross-session message); those are skipped
// below (isInjectedTurn), as are non-interactive runs. Subagent turns do not fire it.
//
// PURPOSE:
//   Stores the owner's words, verbatim, against every authorization request the
//   requesting session registered and left open (event domain.authorization_capture).
//   The executing seat (Ops) reads them beside the numbered act list, judges
//   which acts they cover and writes that reading to the record. NOTHING HERE
//   JUDGES THE WORDS: no prefilter, no classifier, no vocabulary.
//
// RULES:
//   1. >=1 request open for ENGRAM_SESSION_ID (fos_authorization open) -> POST
//      the prompt, byte-for-byte, to /v1/authorizations/captures. One POST per
//      prompt; the server binds it to every open request of the session.
//   2. 0 open -> nothing is sent, nothing is shown.
//   2b. NO THROTTLE: every failure is shown, every time (open check included). A failed
//      capture is never muted: the owner's OK is at stake and a hidden failure is worse
//      than a repeated line.
//   3. Success shows the owner NOTHING (context for the assistant only).
//      Failure (proxy down, open/captures non-2xx, budget hit, or the server
//      answering bound:[] while a request was open) shows the owner ONE line
//      (systemMessage) and tells the assistant in context.
//
// DISCIPLINES:
//   - FAIL-SOFT for the turn: never blocks the prompt, always exit 0.
//   - FAIL-CLOSED for authorization: a failed capture is never a record.
//   - Budget: 1.5 s total (hard timer), both calls.
//   - The prompt text goes ONLY into the capture body. It is never logged,
//     never written to disk, never put in injected context, systemMessage or
//     stderr.
//
// TRANSPORT: local mTLS proxy 127.0.0.1:${MTLS_PROXY_PORT}, same CA / x-fos-key
// pattern as session-end.close-session.js.
//   open     -> POST /v1/mcp  tools/call fos_authorization {action:'open', session_id}
//   capture  -> POST /v1/authorizations/captures  (REST, not an MCP action)
//
// Input (stdin): { session_id, prompt, prompt_id, transcript_path, ... }.

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');

const BUDGET_MS = Number(process.env.HIVEMIND_AUTHZ_BUDGET_MS) || 1500;
const CAPTURED_BY = 'hook:user-prompt-submit';
const OWNER_LINE = 'Autorização não registrada: responda o OK de novo.';

let emitted = false;
let openIds = null; // set once the open check saw >=1 request open

const INJECTED_MARKERS = [
  /^<task-notification[\s>]/,
  /^\[SYSTEM NOTIFICATION/,
  /^Another Claude session sent a message:/,
  /^<cross-session-message[\s>]/,
];

main();

function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    process.exit(0);
  }
  // Non-interactive run (`claude -p`, e.g. a nested session): never capture.
  // MEASURED under claude 2.1.347: stdin keys are identical to an interactive
  // turn (so stdin cannot tell them apart), but the hook's environment differs:
  //   claude -p        CLAUDE_CODE_ENTRYPOINT=sdk-cli  CLAUDE_CODE_SESSION_ATTENDED=0
  //   interactive      CLAUDE_CODE_ENTRYPOINT=cli      CLAUDE_CODE_SESSION_ATTENDED=1
  // Both are plain environment variables, so this check can be SPOOFED by
  // whoever launches the process. It is a mitigation only; the real guard is
  // the server-side route check and the executing seat's transcript check.
  if (isNonInteractive(process.env)) process.exit(0);
  const prompt = typeof input.prompt === 'string' ? input.prompt : '';
  if (!prompt) process.exit(0);
  // Harness-injected turn (background task-notification, cross-session message, system notification):
  // not the owner speaking, so nothing is captured and nothing is shown.
  if (isInjectedTurn(prompt)) process.exit(0);

  const engramSession = process.env.ENGRAM_SESSION_ID || '';
  const port = process.env.MTLS_PROXY_PORT || '';
  const apiKey = process.env.FOS_API_KEY || '';
  if (!engramSession || !port || !apiKey) process.exit(0);

  const deadline = Date.now() + BUDGET_MS;
  // Hard stop: the prompt passes, the owner is told the capture did not land.
  const guard = setTimeout(() => { emitFailure(openIds); process.exit(0); }, BUDGET_MS);
  guard.unref();

  run({ input, prompt, engramSession, port, apiKey, deadline })
    .catch(() => emitFailure(openIds))
    .then(() => process.exit(0));
}

function isNonInteractive(vars) {
  return vars.CLAUDE_CODE_SESSION_ATTENDED === '0' || /^sdk/i.test(String(vars.CLAUDE_CODE_ENTRYPOINT || ''));
}

// MEASURED under claude 2.1.347: UserPromptSubmit also fires on injected turns, and its stdin is
// key-for-key identical to a typed turn (session_id, transcript_path, cwd, prompt_id, permission_mode,
// hook_event_name, prompt); the transcript row (origin.kind / promptSource / turnOrigin) is not yet written
// when the hook runs. No structural discriminator exists, so this matches the envelope marker at the very
// START of the prompt (a typed prompt that quotes one mid-text is still captured).
// Residual: a scheduled wakeup (turnOrigin "scheduled") carries free text with no marker; it cannot be told
// apart here. The server-side twin and the executing seat's transcript check cover it.
function isInjectedTurn(prompt) {
  const head = prompt.trimStart().slice(0, 80);
  return INJECTED_MARKERS.some((re) => re.test(head));
}

async function run(ctx) {
  const { input, prompt, engramSession } = ctx;
  const open = await openRequests(ctx);
  if (!open) return emitFailure(null); // proxy down / unreadable: nothing recorded, say so once
  const ids = open.filter((r) => r && r.request_id).map((r) => String(r.request_id));
  if (ids.length === 0) return; // rule 2: 0 open -> nothing
  openIds = ids;

  const payload = {
    session_id: engramSession,
    prompt_text: prompt,
    prompt_sha256: crypto.createHash('sha256').update(prompt, 'utf8').digest('hex'),
    captured_by: CAPTURED_BY,
    claude_session_id: input.session_id || '',
    // The row is not written yet at hook time, so no judgment here: the id lets the executing seat
    // prove from the transcript that this turn was typed (bin/authz-turn-check.js). Absent = not provable.
    ...(typeof input.prompt_id === 'string' && input.prompt_id ? { prompt_id: input.prompt_id } : {}),
    transcript_path: input.transcript_path || '',
    captured_at: new Date().toISOString(),
  };
  const res = await post(ctx, '/v1/authorizations/captures', payload);
  if (!res || res.status < 200 || res.status >= 300) return emitFailure(ids);
  const bound = boundIds(res.raw);
  // The server binds on ITS receive time, so `bound:[]` while this hook saw requests open means nothing was
  // recorded (lapsed / cancelled in between, or an identity mismatch): the owner is told, never left to assume.
  if (bound.length === 0) return emitFailure(ids);
  emitContext(`authorization captured for request(s) ${bound.join(', ')}; pass the request id to the executing seat, which reads the owner's words.`);
}

function boundIds(raw) {
  try {
    const b = JSON.parse(raw).bound;
    return Array.isArray(b) ? b.map(String) : [];
  } catch {
    return [];
  }
}

// One line to the owner (systemMessage) + context for the assistant. Never the prompt.
function emitFailure(ids) {
  const who = ids && ids.length ? ids.join(', ') : 'unknown (open check failed)';
  write({
    systemMessage: OWNER_LINE,
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: `authorization capture FAILED for request(s) ${who}; nothing recorded. The owner was told to answer again.`,
    },
  });
}

function emitContext(text) {
  write({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: String(text) } });
}

function write(obj) {
  if (emitted) return; // never two lines
  emitted = true;
  try {
    process.stdout.write(JSON.stringify(obj) + '\n');
  } catch { /* fail-soft */ }
}

// ── transport ────────────────────────────────────────────────────────────
function readCa() {
  return fs.readFileSync(path.join(os.homedir(), '.engram', 'mtls', 'local-https', 'ca.cert.pem'));
}

function post(ctx, urlPath, bodyObj) {
  return new Promise((resolve) => {
    let ca;
    try { ca = readCa(); } catch { return resolve(null); }
    const remaining = ctx.deadline - Date.now();
    if (remaining <= 0) return resolve(null);
    const body = JSON.stringify(bodyObj);
    const req = https.request(
      {
        host: '127.0.0.1',
        port: Number(ctx.port),
        path: urlPath,
        method: 'POST',
        ca,
        headers: {
          'x-fos-key': ctx.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          'Content-Length': Buffer.byteLength(body),
        },
        timeout: remaining,
      },
      (res) => {
        let raw = '';
        res.on('data', (d) => { raw += d; });
        res.on('end', () => resolve({ status: res.statusCode, raw }));
      },
    );
    req.on('error', () => resolve(null));
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.write(body);
    req.end();
  });
}

async function openRequests(ctx) {
  const res = await post(ctx, '/v1/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'fos_authorization', arguments: { action: 'open', session_id: ctx.engramSession } },
  });
  if (!res || res.status !== 200) return null;
  try {
    const line = res.raw.split('\n').find((l) => l.startsWith('data:'));
    const env = JSON.parse(line ? line.slice(5).trim() : res.raw);
    const out = JSON.parse(env.result.content[0].text);
    const list = Array.isArray(out) ? out : out.requests || out.open || out.items;
    return Array.isArray(list) ? list : null;
  } catch {
    return null;
  }
}
