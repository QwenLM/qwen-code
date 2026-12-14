# Web Shell welcome suggestions E2E

## Baseline

Use the global Qwen CLI to check the daemon and the unmodified Web Shell.
Use synthetic paths, an isolated Qwen home and runtime, and loopback model
endpoints. Check the version with `qwen --version` and inspect `GET /capabilities`
for `workspace_generation_options`. Confirm the existing welcome page has the
composer and starts no welcome suggestion request.

## Browser groups

Run from `packages/web-shell` with
`npm run test:e2e -- web-shell.welcome-suggestions.spec.ts --project=chromium`.
Use a dedicated Playwright port when another Web Shell harness is running.

1. Open the test host with workspace A and B registered. Both may have a cache.
   Verify zero generation requests on initial open. Refresh explicitly,
   verify a single request with the selected workspace ID and fast-only policy,
   and verify that a fresh result including an empty array suppresses another
   request. Expire the cache and verify a new generation.
2. Delay A's response, switch to B using the composer picker and refresh B.
   Let A complete after B. Return to A, remount and reload. Verify that cached
   results only appear for their workspaces and host context keys.
3. Wait for the daemon connection before verifying that a daemon without
   generation options, an untrusted workspace, and a Live workspace expose no
   refresh scope. Return a missing-fast-model error and invalid model output on
   stale refresh and confirm the existing suggestions stay visible.
4. With both default and custom renderers, type an existing draft and select a
   suggestion. Verify editable prompt text, recover the previous text through
   input history, and confirm that a session is created only on manual submit.
   In shell mode, selection preserves the unsent command and prompts the user
   to return to the prompt editor.
5. Remove `AbortSignal.any` before loading the host to exercise the fallback
   required by older supported browsers. Refresh the suggestions and verify
   that the host context reaches the model and the suggestions render.

## Daemon group

Run `npm run build && npm run typecheck && npm run bundle` from the worktree
root. Run the browser case with `node dist/cli.js`, one loopback daemon, two
registered workspaces and two independent OpenAI-compatible loopback fixtures.
Seed each workspace with a distinct recent user task title. Inspect the
generation request received by each fixture and verify its model ID, local
task title and host context. Compare workspace session inventories before and
after refresh. This group can run independently from the browser route mocks.

## Results

- The global CLI baseline ran on `0.28.3-preview.3`. The welcome composer
  appeared and the daemon did not advertise `workspace_generation_options`.
  The new test host on this daemon exposed no refresh action and made zero
  generation or model requests.
- All seven targeted Chromium cases passed. They covered host-triggered refresh,
  deduplication, expiry and failures, cached empty results, scope switching,
  unmounting during refresh, older daemon support, and the draft interactions.
- The bundled `0.29.1` CLI passed browser verification on one real daemon with
  two loopback model endpoints. Workspace A sent its task and host context to
  `gpt-5.5`. Workspace B sent its own task and context to `gpt-5.4-mini`.
  A finished after B without changing B's list. Both workspaces had the same
  session inventories before and after refresh. Both renderer styles restored
  the previous draft through `Ctrl+R` and sent the edited prompt only when
  submitted manually.
- The compatibility follow-up passed all ten Chromium cases. With
  `AbortSignal.any` removed before navigation, the refresh reached the generation
  endpoint with the host context and rendered the result.
