# Managed Agent OpenAPI layout

[English](managed-openapi-layout.md) | [简体中文](managed-openapi-layout.zh-CN.md)

## Decision

The 1,047,710-byte contract leaves 866 bytes below 1 MiB. This is an inline content threshold, not an OpenAPI limit; `scripts/check-contract-open-prs.js` supports larger files. Keep the document below that threshold without removing descriptions or changing references. Put short scalar-only objects on one line when they fit 80 columns, then run repository Prettier. Keep larger structures expanded. Expanding these leaves again would consume the savings.

## Verification

The version gate compares trimmed text, so advance only `info.version` from `1.181.0` to `1.181.1`. Reject duplicate keys in both documents and compare all parsed data after restoring the old version in memory. Require identical generated WebShell bytes, passing consumer tests, formatting and version checks. The result is 949,086 bytes. Recheck size and advance the version separately for any later API change.
