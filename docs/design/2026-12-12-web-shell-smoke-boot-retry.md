# Boot retry for Web Shell smoke tests

[English](2026-12-12-web-shell-smoke-boot-retry.md) | [简体中文](2026-12-12-web-shell-smoke-boot-retry.zh-CN.md)

## Problem

A failed boot script can strand Vite-backed smoke tests on a blank page. The
mock-daemon helper installs retry protection, but standalone tests such as the
Managed context-compression spec navigate without that helper.

## Design

Use a shared Playwright test fixture to install the existing retry logic on
the standard page before test code can navigate. Dedicated boot-retry scenarios
keep their explicit setup so they can control when the listener is installed.
The mock-daemon helper continues to cover callers that supply their own page,
including the separate visuals suite. The existing bounded backoff is unchanged.

## Acceptance

Serve a standalone page with one entry module through Playwright routing.
Abort the first module request. The page must retry and render the entry
module's content. With Playwright's default page fixture, the content should
stay absent. The dedicated boot-retry scenarios should still pass. This
isolates fixture wiring from application APIs. Shared-runner network isolation
is covered separately by #18547.
