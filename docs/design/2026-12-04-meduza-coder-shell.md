# Meduza Coder Web Shell

[English](2026-12-04-meduza-coder-shell.md) | [简体中文](2026-12-04-meduza-coder-shell.zh-CN.md)

## Problem and current state

The Web Shell currently presents Qwen Code branding and a neutral monochrome theme. This fork needs a distinct Meduza Coder identity while retaining the existing shell, daemon, and model-provider behavior.

## Goals and scope

- Present Meduza Coder as the default Web Shell name in the sidebar, browser tab, install manifest, and daemon connection screen.
- Give dark and light themes a consistent teal accent and a distinct Meduza mark.
- Keep operator-configured white-label names and logos working.
- Keep model authentication and provider selection unchanged.

This change does not add a GitHub Copilot adapter or promise unlimited model usage. It does not change the CLI identity, daemon protocol, or model-provider terms.

## Proposed solution

Use the existing Web Shell brand resolver with `Meduza Coder` as its built-in fallback. Update the standalone browser metadata, PWA manifest and public icon, and the sidebar fallback mark. Apply a dark blue-green surface palette and teal primary accents to the shell and its portalled dialogs; preserve the light theme while applying the same accent.

## Decisions and constraints

- Reuse existing `ui.brand` settings and `WebShellBrand` props rather than adding a second branding system.
- Keep product identifiers and daemon storage keys unchanged for compatibility.
- Do not access private Copilot endpoints, reuse credentials outside their supported flow, or bypass account and usage limits.
- Use an original abstract jellyfish mark rather than copying a third-party logo.

## Risks

The visual treatment is an initial Meduza Coder direction, not a pixel-match to a supplied reference (none was included). Existing custom provider credentials and plan limits remain in force.

## Validation plan

- Run the focused Web Shell brand, standalone-auth, title, and PWA asset unit tests.
- Run Web Shell formatting and type checks.
- Verify the dark/light palette and browser/PWA identity in the Web Shell.
- The global `qwen` CLI was unavailable during baseline inspection, so the repository-prescribed CLI dry run could not be performed.

## Acceptance criteria

- An unconfigured Web Shell identifies itself as Meduza Coder and uses the Meduza icon.
- Dark and light themes both use the Meduza teal accent without breaking the existing white-label brand override.
- Model-provider behavior remains unchanged; no unlimited Copilot access is represented as available.
