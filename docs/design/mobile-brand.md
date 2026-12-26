# Mobile sidebar brand name

[English](mobile-brand.md) | [简体中文](mobile-brand.zh-CN.md)

## Problem and decision

Compact sidebar CSS hides even custom names, making installations with the same logo hard to distinguish. Show the configured name by default. In Appearance, save `showMobileBrandName` with the browser's other appearance preferences. Only explicit `false` hides the label visually on compact screens. Keep the accessible name and leave server branding and desktop collapse behavior unchanged. Hosts without browser appearance settings keep the compact icon-only fallback.

## Acceptance

Check a custom name at 320px: truncate on one line without pushing actions outside the sidebar. Turn the switch off, reload, check icon-only mode, widen to desktop to confirm the name returns, then re-enable on mobile.
