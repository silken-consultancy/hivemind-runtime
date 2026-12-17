#!/usr/bin/env node
// HiveMind — authz-turn-check: was this capture a turn the owner typed?
// .claude/hooks/bin/authz-turn-check.js
//
// Usage: authz-turn-check.js --transcript <path> --prompt-id <id> --prompt-sha256 <hex> --not-before <ISO>
// Prints ONE JSON line with the verdict and field names only (never transcript text).
//   verdict typed -> exit 0; every other verdict -> exit 1; bad usage -> exit 2.
// --prompt-sha256 is the capture's own prompt_sha256: it binds the capture to THIS turn's text
// (a replayed old prompt_id with new text is not typed).
// --not-before is the authorization request's created_at: an older human turn is refused.
// The transcript must be a regular file under the Claude projects dir (symlink/FIFO/outside = not_typed).
// Only `typed` may be cited as the owner's OK. Any other verdict, or a capture
// without prompt_id, is not the owner's OK.

'use strict';

const { turnOrigin, VERDICTS } = require('../lib/transcript-turn-origin.js');

function arg(name) {
  const i = process.argv.indexOf(name);
  return i > -1 && i + 1 < process.argv.length ? process.argv[i + 1] : '';
}

async function main() {
  const transcript = arg('--transcript');
  if (!transcript && !process.argv.includes('--prompt-id')) {
    process.stderr.write('usage: authz-turn-check.js --transcript <path> --prompt-id <id> --prompt-sha256 <hex> --not-before <ISO>\n');
    process.exit(2);
  }
  const res = await turnOrigin(transcript, arg('--prompt-id'), arg('--prompt-sha256'), arg('--not-before'));
  process.stdout.write(JSON.stringify(res) + '\n');
  process.exit(res.verdict === VERDICTS.TYPED ? 0 : 1);
}

main().catch(() => {
  process.stdout.write(JSON.stringify({ verdict: VERDICTS.NOT_TYPED, origin_kind: null, reason: 'checker error' }) + '\n');
  process.exit(1);
});
