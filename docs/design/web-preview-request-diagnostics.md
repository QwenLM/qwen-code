# Web preview request diagnostics (S10)

[English](web-preview-request-diagnostics.md) | [简体中文](web-preview-request-diagnostics.zh-CN.md)

## Problem and scope

S7 groups console errors, but a handled HTTP failure can leave no log. Offer an independent, default-off control in the current local bridge drawer. Do not change navigation, viewport, console rounds or drafts.

## Design and limits

- Web Shell transfers a fresh MessagePort to the ready iframe at its exact proxy origin on opt-in. The serve bridge checks parent, origin, channel and nonce. No new HTTP calls, polling or retries. An acknowledgement distinguishes unsupported bridges.
- A separate injected observer forwards application fetch calls once. Support only root-relative string paths on the proxy with a same-origin base, standard methods and direct same-origin HTTP 400–599 responses. Skip redirects, ambiguous methods, Request objects, XHR and network errors. Measure rounded milliseconds to response headers, not download time. Cached fetch references may bypass observation.
- Send only status, method, elapsed time and masked path depth (up to six placeholders); never copy segments, query, fragment, headers, credentials or bodies. Validate again at the receiving port. Page reports are advisory, never trusted input to a prompt. Stop after 50 reports. Keep only in component memory. Disable, clear, drawer close or document/session replacement discards results and retires the port and wrapper. Ignore late responses.

## Acceptance and open questions

Unit-test filtering, bounds, forwarding and cleanup. Verify in Chromium against a local fixture: no added requests, no pre-opt-in events or third-party data, no prompt, readable narrow layout and reset on close. No open decisions; broader API coverage is out of scope.
