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

| Consumer                                   | What it asserts                                                                                                                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `forProfile()` (production)                | routes by the declaration                                                                                                                                                                |
| `ManagedLoopSkillTest` (Java)              | for **every** `WorkspaceToolProfiles` constant, discovered by reflection, `forProfile` returns a skill iff the declaration names it, and the body is the sidecar the declaration selects |
| `managed-loop-skill.test.ts` (core parity) | the declaration's profile→key mapping equals the expected mapping, and its **value** set equals `MANAGED_LOOP_PROFILES` (the keys are four profiles sharing three sidecars)              |

The Java test is what binds the declaration to behaviour; the TypeScript test is
what binds it across languages. Neither can drift alone.

`loopBearingProfiles` and its synthetic witness are **deleted**: the creator set
is now the declaration's key set, so classifying constants by their doc comment
would be a second, weaker oracle for a fact that is already machine-readable.

## What this does not cover

- **Coverage given up: a documented-but-undeclared creator.** The deleted prose
  oracle DID catch the realistic shape — add a constant whose Javadoc follows the
  house style and forget the routing — because it classified the constant as
  loop-bearing and required it to be routed. All four current creators document
  themselves that way. With the declaration, such a constant is absent from
  `PROFILE_KEYS`, the Java test's expected map has no entry for it, and both
  suites stay green. That is a **regression this change accepts**, not a limit
  the prose oracle shared: its measured false green was the narrower case of a
  constant whose doc LACKS the keywords. What remains is the exhaustive Java
  enumeration plus the expected mapping, which catch a wrong or dropped entry
  but not an omitted declaration. Any machine-readable creator set has the same
  "forgot to declare" gap; the prose oracle's reach came from the doc being
  written naturally, and it paid for that with a false red on every reword.
- **The TypeScript reader still reads Java text.** It reads a data declaration
  rather than control flow, which is the named defect: rewriting `forProfile`
  can no longer redden `packages/core`. Rewriting the _declaration itself_ into
  another construction (`Map.ofEntries(entry(...))`, a static block) would still
  break the reader. That surface is one declaration in one file, not an
  unbounded family of rewrites. The reader fails closed with a named message on
  three shapes, each with a committed fixture: the declaration is gone, a
  profile is declared twice (which `Map.of` would reject at class
  initialisation), or an entry names a profile the pair pattern could not read
  — a hyphenated or parenthesised key, for instance. That last check was added
  after an adversarial pass measured the reader silently returning a smaller
  mapping for those keys.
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

| File                                                                       | Change                                                            |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| `packages/managed-agent-server/persistence/…/ManagedLoopSkill.java`        | declare `PROFILE_KEYS`; `forProfile` looks up instead of chaining |
| `packages/managed-agent-server/verification/…/ManagedLoopSkillTest.java`   | exhaustive reflection-driven routing test                         |
| `packages/core/src/skills/bundled/loop/managed-loop-skill.test.ts`         | read the declaration; delete the prose classifier and its witness |
| `docs/design/2026-11-30-managed-loop-routing-declaration.md` + `.zh-CN.md` | this design                                                       |
