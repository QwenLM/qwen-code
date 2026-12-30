# Custom model setup in Web Shell

[English](web-shell-custom-model.md) | [简体中文](web-shell-custom-model.zh-CN.md)

## Problem and scope

The custom OpenAI path shows nine labels, skips the provider list and separates three related inputs. Reduce navigation without changing built-in providers, subscriptions or the daemon contract.

## Design

In `AuthMessage.tsx`, keep group selection and explicit review. Between them, show one form with a combined protocol/API selector, Base URL, masked API key and model IDs. Use the catalog to limit choices. Keep custom addresses when switching formats. Put the existing purpose and tuning controls in a collapsed section. Reveal invalid advanced settings. Preserve values on return from review. Show the destination but not the key. Only Save installs the provider.

## Acceptance

Check validation, format changes, request fields, Back and built-in flows in DOM tests. Check localized labels, scrolling and review on desktop, tablet and phone. Verify a manual prompt after saving with a local endpoint. No open questions.
