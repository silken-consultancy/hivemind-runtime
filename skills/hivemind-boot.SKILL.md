---
name: hivemind-boot
description: Boot a HiveMind session — load your identity and the project's context from the engram. Use at the very start of a HiveMind session, or when the user says "boot", "/boot", "iniciar", or asks you to load a project.
---

<!-- Generated from the canonical HiveMind stub source. Do not edit by hand. -->

Run the boot procedure the engram MCP server serves: call `fos_procedure({ id: "boot" })` (if your client defers tool schemas, load it first; a device bridge may expose it under its own prefix) and execute the returned body verbatim and in full. Nothing else runs alongside it.

Read the environment with `echo "slug=$ENGRAM_SLUG session=$ENGRAM_SESSION_ID device=$ENGRAM_DEVICE_ID"` (no shell: omit all three). Empty or a literal `$` name is absent: omit it, never guess.

If the call fails, the body is empty or the engram does not answer, **stop** and say the HiveMind session could not start. Never improvise identity or state, and never use a local or cached copy.
