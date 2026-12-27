# Subscription usage and reasoning defaults

[English](subscription-usage.md) | [简体中文](subscription-usage.zh-CN.md)

## Problem and scope

The CLI statistics panel reports local activity. Subscribers need their weekly
balance and reset time before running out. The CLI also guesses a default effort
that can differ from the model's actual default. Keep the existing statistics,
model request budget mapping, language headers and other clients unchanged.

## Design

- In `subscription-session.ts`, use the existing device session to read
  `GET /api/v1/usage`. Retry a rejected token once, reject redirects and discard
  results after an account change. Accept missing fields. Keep the quota separate
  from local statistics and never use the rounded percentage to gate inference.
- In `StatsDialog.tsx` and `dialogs-stats-skills.tsx`, show Usage after Session only
  for the active signed-in Qwen Subscription. Both renderers share loading and
  presentation logic. Read the email separately from the existing user profile.
  Refresh on open and on entering Usage, reusing successful results for up to
  60 seconds per session to match the server cache. No polling or disk cache.
- Show the plan, remaining percentage, and local reset time from epoch milliseconds.
  Identify pending estimates and exhaustion (`lowCredits.zeroCredits`). A missing
  field or failed request shows a dash without blocking other statistics.
- In `subscription-models.ts` and `modelRegistry.ts`, carry `default_effort`
  with the advertised levels through model and scene refreshes. Honor explicit
  choices first. When the server lists levels but omits a valid default, prefer
  medium if available, then the first listed level.
- Without advertised levels, use the configured or built-in model capabilities.
  Toggle-only models offer no tiers. For unknown models, `/effort` offers all
  five tiers and leaves the request budget unset unless explicitly configured.
- In both terminal renderers, `/effort` labels the model's resolved default tier
  with `Default`. Choosing another tier moves the selection but leaves the label
  in place. Omit the label if the model has no known default tier. In
  `EffortDialog.tsx` and `dialogs-modes.tsx`, start the cursor at a valid
  selection, then the model default, then the first row. Opening or dismissing
  the dialog does not write a preference.
- Both renderers use the same interactive command list to show the current
  model's tiers in the `/effort` argument hint. Recompute the hint on model
  changes and catalog refreshes from the same local capabilities the picker
  uses. For toggle-only models, explain why no tiers are available. Keep Enter
  bound to opening the dialog and avoid repeating tiers in the description.

## Acceptance and verification

Exercise both renderers with and without a subscription. Check tab order, account
changes, missing fields, pending and exhausted states, and retry after failure.
Test both catalog refresh directions, an old cache, and explicit effort overrides.
Check hints and initial focus after switching models. No open design questions.
