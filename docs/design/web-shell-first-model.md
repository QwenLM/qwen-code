# Connect the first model in Web Shell

[English](web-shell-first-model.md) | [简体中文](web-shell-first-model.zh-CN.md)

## Problem

A fresh workspace can show `coder-model` with an empty picker. The first message fails with a raw session error. The suggested `/auth` can rank below a fuzzy match.

## Design

Use the existing workspace provider snapshot in the welcome composer. Offer setup in the model slot and empty picker only for a known empty configuration. Exclude loading, failed or stale snapshots, restricted hosts and active sessions. An empty list alone does not prove that environment credentials are missing. Never block submission based on a snapshot.

On a model authentication challenge during first submission, open the existing provider dialog for the same draft. Localize the notice and the chat provider save confirmation. Keep service-specific guidance and sync warnings. Do not change daemon login, permissions or protocols.

Put model management before auxiliary settings. Promote exact slash names before truncation without changing other matches.

## Acceptance

On desktop, tablet and phone, cancel or save without losing the draft or sending it automatically. Verify explicit send and reload. Check that configured users need no extra requests or clicks, that `/auth` wins over `/workflow-authoring`, and that daemon access errors do not start provider setup.
