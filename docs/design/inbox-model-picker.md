# Event Inbox model picker

[English](inbox-model-picker.md) | [简体中文](inbox-model-picker.zh-CN.md)

## Design

Native selects make long catalogs hard to scan. `InboxModelPicker` uses a Web Shell popover with a searchable list. The parent owns the value, empty choice, allowed IDs and validation. Catalog entries enrich allowed IDs only. The SDK declares ID and label, not provider. Use an explicit string `provider` when present; otherwise group by Inbox HTTP or runtime source, never by parsing names. Show a missing selection without making it selectable. No API, scheduling or persistence changes.

## Acceptance

Component tests cover filtering, restricted IDs, empty and unavailable values, focus, Escape, selection and localization. After wiring, verify keyboard and touch in Inbox, narrow layouts and both themes; Escape must close only the picker.
