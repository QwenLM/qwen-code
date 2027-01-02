# Legacy Qwen OAuth refresh

[English](legacy-oauth-refresh.md) | [简体中文](legacy-oauth-refresh.zh-CN.md)

## Problem

Rebuilding a model client during workspace reload can start a device grant
without a login request. A new OAuth client can also lack the refresh token
when a previous client populated the shared cache and the file is unchanged.
Both cases were reproduced independently of the reported two-minute cadence.

## Decision

Only explicit ACP authentication for legacy Qwen OAuth opts into device login.
Keep boolean startup arguments compatible. Ordinary generator creation, model
switching and reload may refresh existing credentials but cannot request a
device code. Leave Subscription, API key and Serve device endpoints unchanged.
If clearing the previous login fails, stop explicit OAuth reauthentication
before it can reuse that account. A missing file is normal for first login.

Use the shared credentials when refreshing a new client. Under the existing
file lock, check for rotation before choosing the token to use and preserve
that token if the issuer does not return a replacement. Do not restore a
deleted file from a stale cache for a new client.

The next regular file check after logout invalidates even an unexpired
cached token. Refresh always reads the file before sending the request,
even if its timestamp is unchanged. If a read or validation fails, stop
without publishing the response and retry the read on the next request.
Only missing or rejected credentials prompt the user to sign in again.

Keep login and logout independent of network latency. They share a short file
lock with the final refresh update. Under this lock, reread both tokens even
if the file timestamp is unchanged. If a newer login has replaced either
token, keep that login. If the user signed out, discard the response. Only
remove credentials on HTTP 400 or 401 if they still match the request.

## Verification

Test repeated background failures with no device requests or browser launches,
successful explicit login with and without browser launch, and refresh with
unchanged and rotated credential files. Exercise Desktop reload with simulated
credentials and check Subscription and API key regressions.
Complete a login or logout while a refresh is pending. Check both memory
and disk after the old response, including HTTP 200, 400 and 401.
Hold the write lock during reauthentication and verify that it fails without
changing the account. Release the lock and retry successfully.
Check cross-process logout, same-timestamp replacement and an unreadable
file during refresh. Network, lock and file errors must not suggest login.
