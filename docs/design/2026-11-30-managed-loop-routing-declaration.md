# Managed loop routing as a machine-readable declaration

- Status: proposed
- Related: [#17673](https://github.com/QwenLM/qwen-code/issues/17673) items 4 and 6,
  [Managed loop skill asset](2026-11-14-managed-loop-skill-asset.md) (#17272),
  [Managed loop fire E2E](2026-11-17-managed-loop-fire-e2e.md) (#17506)
- 中文版: [2026-11-30-managed-loop-routing-declaration.zh-CN.md](2026-11-30-managed-loop-routing-declaration.zh-CN.md)

## Problem

Two guards in `packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts`
read Java **source text** rather than the behaviour it produces, and both
failure directions are measured, not assumed.

**Item 4 — the routing scrape is shape-dependent.** `resolveJavaRouting` matches
an `if / else if` chain of `WorkspaceToolProfiles.X.equals(profile)` followed by
`key = "…";` and re-derives Java's first-match-wins resolution in TypeScript.
A behaviour-preserving rewrite of `forProfile()` — a switch expression, a map
lookup, an early return — reddens `packages/core` although no workspace receives
a different body. The scrape also lives in a sibling package from the code it
pins, so the module that owns the routing cannot see the constraint.

**Item 6 — the creator classification reads Javadoc prose.** `loopBearingProfiles`
decides by `/loop|cron/i` over the doc comment above each `WorkspaceToolProfiles`
constant, because Java carries no machine-readable creator declaration. A
docs-only reword that drops the keywords reddens the suite with routing
unchanged; an unrouted loop-bearing constant whose doc lacks them stays green.
The doc capture was tempered so it cannot swallow an intervening comment, but
the oracle is still prose.

Both are the same root cause as item 1, which landed in #18010: **the oracle is
not the thing that runs.**

## Decision

Declare the routing once, as data, in the class that owns it, and have every
consumer read that declaration instead of re-deriving it.

`ManagedLoopSkill` gains an immutable `PROFILE_KEYS` map from workspace profile
constant to sidecar key:

```java
private static final Map<String, String> PROFILE_KEYS = Map.of(
        WorkspaceToolProfiles.SHELL_V4, "union",
        WorkspaceToolProfiles.FILES_V4, "cron",
        WorkspaceToolProfiles.INTERNAL_TEAM_LEAD_V2, "cron",
        WorkspaceToolProfiles.SHELL_V3, "wakeup");
```

`forProfile()` looks the profile up in it and returns `null` when absent. The
routing chain disappears, so there is no control flow left for a reader to
re-derive.

Four consumers, one declaration:

| Consumer                                         | What it asserts                                                                                                                                                                                                                               |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forProfile()` (production)                      | routes by the declaration                                                                                                                                                                                                                     |
| `ManagedLoopSkillTest` (Java)                    | for **every** `WorkspaceToolProfiles` constant, discovered by reflection, `forProfile` returns a skill iff an independent expected map names it, and the body is the sidecar that map selects                                                 |
| `managed-loop-skill.test.ts` (documented subset) | every constant whose Javadoc declares a /loop creator is present in the declaration                                                                                                                                                           |
| `managed-loop-skill.test.ts` (core parity)       | the declaration's profile→key mapping equals the expected mapping, its **value** set equals `MANAGED_LOOP_PROFILES` (four profiles sharing three sidecars), and `ManagedLoopSkill.java` actually reads `PROFILE_KEYS` outside its declaration |

The Java test binds the **intended** routing to `forProfile()`'s runtime
behaviour; the TypeScript parity test binds the **declaration** across languages
and verifies that `ManagedLoopSkill.java` actually reads `PROFILE_KEYS` outside
its declaration (`hasDeclarationRead`). Checking identifier liveness within
`ManagedLoopSkill.java` (comments and string literals stripped, sharing the same
declaration pattern as `declaredRouting`) rather than one fixed call spelling
keeps same-file behaviour-preserving rewrites of `forProfile()` that still
consult `PROFILE_KEYS` green (`Optional::map`, ternary, `getOrDefault`,
same-file helper extraction), while catching an inline rewrite that bypasses
`PROFILE_KEYS` and leaves the declaration dead data.

The Java test's expected mapping is **deliberately a separate literal**, not read
back from `PROFILE_KEYS`. Reading it back would make the assertion tautological —
`forProfile` already routes by that map, so comparing the map to itself certifies
nothing. Two independent statements of the intended routing, each compared
against a different side, are what make a wrong declaration redden.

The prose classifier is **kept in one direction only**. `documentedLoopProfiles`
still reads the Javadoc, but the assertion is a **subset** — documented-loop
implies declared — not the old equality. The direction is the whole point:
equality reddened on a docs-only reword that dropped the keywords, while the
subset stays green on that reword (even when every declared creator is reworded)
and still reddens when a newly documented creator is forgotten in `PROFILE_KEYS`.
Non-vacuity of `documentedLoopProfiles` is witnessed synthetically rather than
by a real-source `length > 0` floor, so a uniform docs-only reword never reddens
while a broken classifier still reddens the suite.

## What this does not cover

- **The subset still has a false red of its own — in the other direction.**
  Measured: rewording a NON-creator constant's doc to ADD `/loop` or `cron`
  ("Reads files. Not a cron tool provider.") makes the guard demand it be
  declared, so the suite reddens with routing unchanged. Dropping keywords from
  a DECLARED creator is the direction the subset fixes; adding them to a
  non-creator is the direction it keeps. Any guard that reads prose has this
  edge, and it is disclosed rather than claimed away.
- **Keyword-free creators — split by whether the constant is routed.**
  - **Unrouted** constant whose doc lacks `/loop` or `cron`: invisible to both
    the old equality oracle and the new one-way subset (the shared residual).
  - **Routed** constant (declared in `PROFILE_KEYS` and the expected map) whose
    doc lacks `/loop` or `cron`: caught by the old equality oracle (measured at
    base: 34/35 red), **deliberately accepted** by the one-way subset (35/35
    green) — the same relaxation that keeps docs-only rewords of routed creators
    green.
  - The forgotten-declaration shape — house-style doc with `/loop` or `cron`, no
    `PROFILE_KEYS` entry — is **covered** by the subset, so it is not a limit of
    this design.
- **The TypeScript reader still reads Java text.** It reads a data declaration
  rather than control flow, which is the named defect: rewriting `forProfile()`
  into another control-flow shape that still reads `PROFILE_KEYS` can no longer
  redden `packages/core`. Rewriting the _declaration itself_ into another
  construction (`Map.ofEntries(entry(...))`, a static block) would still break
  the reader. That surface is one declaration in one file, not an unbounded
  family of rewrites. The reader fails closed with a named message on every
  shape outside the exact grammar, each with a committed fixture: missing
  declaration, duplicate declaration, duplicate profile key (which `Map.of`
  rejects at class initialisation), and a **whole-body grammar check** over
  `Map.of(...)` that rejects any argument not matching
  `WorkspaceToolProfiles.<NAME>, "<key>"` — closing hyphenated keys,
  parenthesised keys, string-literal profile keys, alias-spelled entries
  (`SOME_ALIAS, CRON_KEY`), and an empty `Map.of()` in one check instead of
  partial count heuristics.
- **Static liveness boundary.** `hasDeclarationRead` scans `ManagedLoopSkill.java`
  only (where `PROFILE_KEYS` is `private`), shares `PROFILE_KEYS_DECLARATION`
  with `declaredRouting`, and fails closed (`false`) when that declaration is
  absent or duplicated (such as a static-block initialisation). Moving the
  lookup into a helper in **another file** therefore reddens core parity unless
  the declaration moves with it or the reader is updated; and a deliberate
  dead-read decoy (`if (PROFILE_KEYS.isEmpty())` alongside an inline bypass) is
  outside static identifier liveness, as with SpotBugs' unread-field check.
- **Pre-existing supply-key scrape.** `managed-loop-skill.test.ts` keeps its
  pre-existing `sidecars()` supply-key check (`"(\w+)", readSidecar(`); it reads
  a `Map.of` literal rather than control flow, and every sidecar key selected by
  `PROFILE_KEYS` is also loaded and asserted at runtime by `ManagedLoopSkillTest`.
- No change to which workspace receives which body. The equivalence is proved,
  not asserted: the Java test enumerates every declared constant and compares
  against the mapping the chain produced.

## Verification

- Java: `ManagedLoopSkillTest` runs the exhaustive enumeration; a wrong key, a
  dropped entry and an entry naming an undeclared profile each redden it.
- TypeScript: the core parity suite keeps its supply-key, mapping, liveness and
  one-way subset assertions; a changed declaration, an inline bypass that drops
  `PROFILE_KEYS`, or an undeclared documented creator each redden it.
- Equivalence: the expected mapping in both suites is the one the `if / else if`
  chain produced at the base commit, read from the base source rather than
  copied from memory. Rewriting `forProfile()` with a different control flow
  that still reads `PROFILE_KEYS` (`Optional.ofNullable(profile).map(PROFILE_KEYS::get)`)
  keeps both suites green.
- Mutation witnesses in the established style: apply the wrong edit, watch the
  matching assertion redden, restore byte-equal.

## Files affected

| File                                                                       | Change                                                                                                    |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `packages/managed-agent-server/persistence/…/ManagedLoopSkill.java`        | declare `PROFILE_KEYS`; `forProfile` looks up instead of chaining                                         |
| `packages/managed-agent-server/verification/…/ManagedLoopSkillTest.java`   | exhaustive reflection-driven routing test                                                                 |
| `packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts`         | read the declaration with whole-body grammar + liveness check; narrow prose oracle to a one-way subset    |
| `docs/design/2026-11-30-managed-loop-routing-declaration.md` + `.zh-CN.md` | this design                                                                                               |
| `docs/design/2026-11-17-managed-loop-deferred-pins.md` + `.zh-CN.md`       | mark the superseded routing-chain / equality-oracle passages and close #17673 items 4 and 6 in the record |
