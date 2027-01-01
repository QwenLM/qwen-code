# Event Inbox settings navigation

[English](inbox-settings-navigation.md) | [简体中文](inbox-settings-navigation.zh-CN.md)

## Scope

The long scheduler form obscures project grants and policies. Split only the Web Shell presentation. Keep authorization, scheduling, API payloads and revision checks unchanged.

## Design

`InboxSchedulerSettings` owns one draft and one sticky action bar. `InboxSettingsNavigation` uses shared tabs with wrapping labels. Keep inactive panels mounted but hidden to preserve disclosure state and let the first-error action select the owning panel, expand disclosures and focus the field in document order. Navigation alone must not invalidate preview results.

## Acceptance

Start on models (including pools), or reveal the matching policy for a current-revision prefill. Verify project grants and instructions, sessions and limits including learning, knowledge and policies share validation, preview, discard and save. Check keyboard, touch, narrow layouts and all six languages, including RTL.
