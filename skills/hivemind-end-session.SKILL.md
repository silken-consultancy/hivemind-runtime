---
name: hivemind-end-session
description: Close a HiveMind session — consolidate what happened into the engram and write the continuity handoff so the next boot resumes the thread. Use at the end of a HiveMind session, or when the user says "end session", "/end-session", "close the session", "encerrar", or is wrapping up.
---

<!-- Generated from the canonical HiveMind stub source. Do not edit by hand. -->

Run the end-session procedure the engram MCP server serves: call `fos_procedure({ id: "end-session" })` (if your client defers tool schemas, load it first; a device bridge may expose it under its own prefix) and execute the returned body verbatim and in full. Nothing else runs alongside it.

If the call fails, the body is empty or the engram does not answer, **stop** and say the close was not saved. Never fake a close or improvise a handoff, and never use a local or cached copy.
