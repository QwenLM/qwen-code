# Shared libraries in pinned extension Skills

[English](turn-skill-library.md) | [简体中文](turn-skill-library.zh-CN.md)

## Problem

A workspace selects an installed version. A turn lease protects its managed Store state during execution. A Skill snapshot preserves file contents, but copying only the Skill directory breaks a script that imports a sibling library through the extension root.

## Contract

Native extensions automatically share a standard `lib/` directory across their pinned Skills. No manifest change is needed. Ship one `lib/` beside `skills/`. From `skills/report/`, resolve `../../lib`. Only include files intended for all enabled Skills. Keep credentials outside the library.

For a different directory, set `{"snapshotSkillLib":"runtime"}` in the extension manifest. The snapshot preserves `skills/report/../../runtime` and copies only the named shared directory. Use one sibling of `skills/` with ASCII letters, digits, underscores, hyphens or interior dots. The name `skills` is reserved regardless of case. Absolute paths, nested paths and multiple directories are unsupported. A missing or invalid explicitly named directory fails admission.

Discovery supplies the selected installation root. For each physical root, the snapshot copies the library once alongside the selected Skills, hashes it into their digests, maps file permissions to its source and removes it on disposal. This costs one extra library copy per active turn. The manifest, other root files and disabled Skills stay outside the snapshot.

Existing limits (64 MiB, 4096 entries, depth 32) include library contents. The runtime reserves space for all Skills and required libraries first. When an automatic library is missing, linked, unreadable or exceeds the remaining budget, the snapshot omits that whole library and preserves the flat Skill layout and digest. Scripts that require the omitted library may fail. In `qwen-extension.json`, set `"snapshotSkillLib": true` to require a valid library or `false` to exclude it. Redirected Skill roots and file consistency failures still block admission. No change to activation, generation checks, environment variables or prompt parameters.

When `skills/` is already a symbolic link at discovery, automatic mode preserves the legacy layout without a library. Optional libraries compete for space in Skill name order without changing Skill precedence. When a library is included, both its contents and the Skill directory name contribute to the digest. Clients holding a pre-upgrade digest must refresh it for the current revision without bypassing validation.

## Verification and rollout

Run the [test plan](../../.qwen/e2e-tests/turn-skill-library.md). Upgrade all serving runtimes before removing per-Skill fallbacks. Older runtimes ignore the flag. Restore a compatible extension before rolling back the runtime.
