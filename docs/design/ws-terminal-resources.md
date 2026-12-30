# Web Shell terminal resources

[English](ws-terminal-resources.md) | [简体中文](ws-terminal-resources.zh-CN.md)

## Problem and boundary

The daemon exposes no live terminal inventory. Saved tabs can outlive processes. Registry saturation and concurrent creation both close with 1013; only an explicit capacity error proves a limit. Do not change protocols, managed mode, retry policy or reclaim terminals.

## Decisions

- In TerminalPanel show actionable guidance for explicit capacity errors and conditional guidance for 1013. Keep other failures generic.
- Open TerminalResources from ArtifactPanel’s plus menu or the notice. Count saved tabs, never processes. Include the current panel and intersect saved panels with a fresh active session page qualified by the same trusted workspace. Omit unknown owners and mismatched directories; never scan other workspaces. A partial page or failed lookup is not a complete inventory.
- App supplies the existing session loader and panel state. Navigate to the owner and select the exact restored tab, never create a replacement on a miss. Selection may reconnect or start a shell. Only current tabs use the existing confirmed close path.

## Verification and open question

Check scope, stale navigation, close cancellation, error distinctions and narrow layouts in focused tests and isolated Chromium. A full count and definitive registry limit notice require an authorized inventory and distinct server signal.
