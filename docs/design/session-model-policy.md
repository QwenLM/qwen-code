# Workspace model policies for new sessions

[English](session-model-policy.md) | [简体中文](session-model-policy.zh-CN.md)

## Problem and scope

Without an explicit model, delegated work uses the agent default, even when the parent switched temporarily. Changing that shared default to steer children also changes future conversations. Separate these choices for trusted daemon workspaces. Do not change ordinary switches, existing sessions, scheduled jobs, standalone conversations or Managed backends without this settings capability.

## Design

- The settings schema and daemon workspace settings routes expose `serve.newSessionModel` and `serve.subSessionModel` as workspace-only choices in Web Shell's desktop and mobile Model panel. Both default to `default` (original agent behavior). Each may pin a chat route; only the child accepts `inherit`. The two defaults are independent.
- Bind fixed selections to opaque channel identities, not raw endpoint URLs or credentials. Recheck the destination catalog on write and launch. A stale setting must be visible and resettable; never silently substitute another provider. Settings snapshots tolerate a newer settings version; an unreadable settings layer falls back to the agent default rather than turning model policy into a new session-creation dependency. Channel identity includes the resolved endpoint override from environment or workspace auth settings, not just the provider default, and switching models keeps an applicable override. The channel catalog follows the live selectable model set: Qwen OAuth models appear only when that auth type is active, undiscovered subscription models are excluded, and runtime snapshots or vision-only routes are not policy channels (inheritance refuses a runtime parent).
- For Web Shell's fresh thread requests and new child launches (including Web Shell person sends and new `create_sub_session` calls), explicit choices win and keep their existing create-session behavior, including workspace model persistence and best-effort application; the policy applies only when no model is supplied. Use strict ACP startup selection with `persistDefault: false` for policy results so the shared default model is not rewritten; existing subscription-model provider bookkeeping remains unchanged. A welcome-screen reasoning selection keeps the existing model-plus-reasoning application order and therefore submits the displayed model explicitly; the new-thread policy applies to new threads without a model or reasoning selection. Do not inject a startup choice into single-session attach, resume or follow-up. The target launcher owns the policy. Inheritance compares the caller's confirmed current channel, never a pending selection. Across workspaces compare only an opaque identity. A linked daemon cannot attest the parent and must refuse inheritance for every child launch, including person sends, rather than receive its configuration.

## Validation and open questions

Compare the global CLI and bundled daemon in isolated homes. Verify desktop and phone settings, independent defaults, explicit priority, no writes to the shared model, and rejection on missing or mismatched channels. Test launcher dispatch and scope restrictions. Catalog presence cannot guarantee provider connectivity. No protocol extension for linked inheritance is proposed.
