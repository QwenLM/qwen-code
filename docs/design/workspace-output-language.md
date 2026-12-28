# Workspace model output language

[English](workspace-output-language.md) | [简体中文](workspace-output-language.zh-CN.md)

## Problem

The Web Shell user command cannot target a workspace. Saving a setting alone leaves sessions reading stale instructions.

## Design

Use the workspace settings API from Web Shell settings. The daemon synchronizes `.qwen/output-language.md` for the selected trusted project and asks that runtime's ACP sessions to reload instructions. Clearing the input selects `auto`. Reset restores inheritance. User settings and CLI startup must keep project preferences out of the global file. Display translation remains user-only.

## Acceptance

Check save, restart, reset and live refresh across two projects. Verify the global file and sibling project stay unchanged and handwritten rules cannot be overwritten. No open questions.
