# Pinned extension library

1. Start Serve with a disposable home. Install a native extension with two Skills, each reading `../../lib/value` relative to its Skill directory. Omit `snapshotSkillLib`. Bind v1 in workspace A and v2 in B, with distinct values.
2. Submit a prompt with `pinSkills`, `pinExtensions` and the selected generation. Verify the receipt contains the Skill digest and generation. Run both scripts in A and confirm one shared library with the v1 value.
3. While A holds its lease, change B to v3. Confirm that A still sees v1, B sees v3 and changing A is blocked until release. After release update A, check the new digest and verify that a stale digest prevents execution.
4. Verify that a library symlink skips the entire library by default and fails admission with `snapshotSkillLib: true`. Check that `false` excludes a valid library. Repeat with a project Skill.
5. Set `"snapshotSkillLib": "runtime"` and use `../../runtime/value`. Confirm that the named directory is present, that an unrelated `lib/` is absent, and that a missing named directory or `../other` fails admission.
