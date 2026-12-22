# Mobile access help

[English](mobile-guide-link.md) | [简体中文](mobile-guide-link.zh-CN.md)

## Problem and scope

The mobile access popover explains pairing but does not tell users how to set up HTTPS or install the Web Shell. Keep help inside the popover. Do not change the trigger, daemon or pairing lifecycle.

## Decision

Add one localized text link in `LocalControlQrButton.tsx` and its five message catalogs. Keep it available even when pairing fails. Link to the complete guide on GitHub so the instructions work before and after pairing. Use Simplified Chinese for Chinese locales and English otherwise. Open a new tab without a referrer or opener. Never derive the URL from the invitation. Allow scrolling on short screens.

## Acceptance

Check the closed header and open popover at phone, tablet and desktop widths. Cover both destinations and link isolation in `LocalControlQrButton.test.tsx`. The link must not require another pairing request. GitHub access requires connectivity. No open questions.
