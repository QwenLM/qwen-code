# Saved status cards in read-only transcripts

[English](transcript-status-snapshots.md) | [简体中文](transcript-status-snapshots.zh-CN.md)

## Problem and decision

A host can supply saved MCP and task status blocks without a daemon. Mounting live panels then triggers provider checks and replaces each card with a message error.

Use the existing status card context to select snapshot renderers in both transcript modes. Reuse the parsers and localized labels. Show names and saved states, including empty lists, without polling or actions. The interactive shell keeps its live panels. This leaves record projection and the serialization format unchanged.

## Acceptance

Render both blocks without providers in readonly and document modes. Check the saved values and adjacent messages in a browser. Verify that the transcript bundle excludes the strict action and workspace guards and that interactive task tests pass.
