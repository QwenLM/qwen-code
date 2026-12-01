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

Three consumers, one declaration:

| Consumer                                         | What it asserts                                                                                                                                                                          |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forProfile()` (production)                      | routes by the declaration                                                                                                                                                                |
| `ManagedLoopSkillTest` (Java)                    | for **every** `WorkspaceToolProfiles` constant, discovered by reflection, `forProfile` returns a skill iff the declaration names it, and the body is the sidecar the declaration selects |
| `managed-loop-skill.test.ts` (documented subset) | every constant whose Javadoc declares a /loop creator is present in the declaration                                                                                                      |
| `managed-loop-skill.test.ts` (core parity)       | the declaration's profile→key mapping equals the expected mapping, and its **value** set equals `MANAGED_LOOP_PROFILES` (the keys are four profiles sharing three sidecars)              |

The Java test is what binds the declaration to behaviour; the TypeScript test is
what binds it across languages. Neither can drift alone.

The Java test's expected mapping is **deliberately a separate literal**, not read
back from `PROFILE_KEYS`. Reading it back would make the assertion tautological —
`forProfile` already routes by that map, so comparing the map to itself certifies
nothing. Two independent statements of the intended routing, each compared
against a different side, are what make a wrong declaration redden.

The prose classifier is **kept in one direction only**. `documentedLoopProfiles`
still reads the Javadoc, but the assertion is a **subset** — documented-loop
implies declared — not the old equality. The direction is the whole point:
equality reddened on a docs-only reword that dropped the keywords, while the
subset stays green on that reword and still reddens when a newly documented
creator is forgotten in `PROFILE_KEYS`. Deleting the classifier outright gave
up exactly that catch, which a review round measured against the base commit;
the subset form keeps it without the false red.

## What this does not cover

- **The subset still has a false red of its own — in the other direction.**
  Measured: rewording a NON-creator constant's doc to ADD `/loop` or `cron`
  ("Reads files. Not a cron tool provider.") makes the guard demand it be
  declared, so the suite reddens with routing unchanged. Dropping keywords from
  a DECLARED creator is the direction the subset fixes; adding them to a
  non-creator is the direction it keeps. Any guard that reads prose has this
  edge, and it is disclosed rather than claimed away.
- **A creator whose doc lacks the keywords is still invisible.** The subset
  guard reads the Javadoc, so a new loop-bearing constant documented without
  `/loop` or `cron` is not classified and stays green. That is the residual the
  old equality oracle also had. The forgotten-declaration shape — house-style
  doc, no `PROFILE_KEYS` entry — is **covered** by the subset, so it is not a
  limit of this design; an earlier revision of this record claimed it was
  unavoidable, and a review round disproved that by measurement.
- **The TypeScript reader still reads Java text.** It reads a data declaration
  rather than control flow, which is the named defect: rewriting `forProfile`
  can no longer redden `packages/core`. Rewriting the _declaration itself_ into
  another construction (`Map.ofEntries(entry(...))`, a static block) would still
  break the reader. That surface is one declaration in one file, not an
  unbounded family of rewrites. The reader fails closed with a named message on
  **four** shapes, each with a committed fixture: the declaration is gone; a
  profile is declared twice (which `Map.of` would reject at class
  initialisation); fewer entries parse than profiles are named — a hyphenated
  or parenthesised key, for instance; and the key-literal count EXCEEDS the
  parsed-entry count — an entry keyed by a profile STRING adds two literals and
  no parsed pair, and it names no constant, so it is invisible to both the
  mention count and the Java reflection enumeration. The
  two count checks are **not** redundant: the third catches an unreadable key
  on a named constant, the fourth catches an entry that names no constant at
  all. Both were added after adversarial passes measured the reader silently
  returning a smaller mapping.
- No change to which workspace receives which body. The equivalence is proved,
  not asserted: the Java test enumerates every declared constant and compares
  against the mapping the chain produced.

## Verification

- Java: `ManagedLoopSkillTest` runs the exhaustive enumeration; a wrong key, a
  dropped entry and an entry naming an undeclared profile each redden it.
- TypeScript: the core parity suite keeps its supply-key and mapping assertions;
  a changed declaration reddens them.
- Equivalence: the expected mapping in both suites is the one the `if / else if`
  chain produced at the base commit, read from the base source rather than
  copied from memory.
- Mutation witnesses in the established style: apply the wrong edit, watch the
  matching assertion redden, restore byte-equal.

## Files affected

| File                                                                       | Change                                                                                         |
| -------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `packages/managed-agent-server/persistence/…/ManagedLoopSkill.java`        | declare `PROFILE_KEYS`; `forProfile` looks up instead of chaining                              |
| `packages/managed-agent-server/verification/…/ManagedLoopSkillTest.java`   | exhaustive reflection-driven routing test                                                      |
| `packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts`         | read the declaration; the prose classifier becomes a one-way subset, its capture fixtures kept |
| `docs/design/2026-11-30-managed-loop-routing-declaration.md` + `.zh-CN.md` | this design                                                                                    |
