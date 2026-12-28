# Managed Agent OpenAPI layout

[English](managed-openapi-layout.md) | [简体中文](managed-openapi-layout.zh-CN.md)

## Decision

The contract at this pull request's base is 1,050,326 bytes, 1,750 bytes over the 1 MiB inline-content threshold. That threshold is where `scripts/check-contract-open-prs.js` stops reading inline content; larger files remain valid OpenAPI. Keep the document under it without removing descriptions or changing references. Put short scalar-only objects (values may be strings, numbers including negatives, booleans, or null) on one line when the folded line fits 80 columns, then run repository Prettier. Keep larger structures expanded; re-expanding these leaves would consume the savings.

## Verification

The version gate compares trimmed text, so advance only `info.version`, from `1.182.0` to `1.182.1`. Reject duplicate keys in both documents and compare every parsed value and every raw token after restoring the old version in memory. Require identical generated WebShell bytes, passing consumer tests, formatting and version checks. The result is 951,540 bytes, leaving 97,036 bytes, and no scalar-only object that fits the rule remains expanded. Recheck size and advance the version separately for any later API change.
