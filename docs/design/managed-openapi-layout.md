# Managed Agent OpenAPI layout

[English](managed-openapi-layout.md) | [简体中文](managed-openapi-layout.zh-CN.md)

## Decision

The contract at this pull request's base is 1,050,326 bytes. `ManagedAgentApiContractTest.openApiDocumentFitsGitHubInlineContentLimit`, introduced on the stacked base, requires it to stay under 1,048,576 bytes, and GitHub's default Contents API also stops returning inline content at that size (`encoding: none`). Keep the document under the ceiling without removing descriptions or changing references. Put short scalar-only objects (values may be strings, numbers including negatives, booleans, or null) on one line when the folded line, including any trailing comma, fits 80 columns, then run repository Prettier; Prettier also joins arrays whose folded contents fit, which is why some arrays become single lines too. Keep larger structures expanded; re-expanding these leaves would consume the savings.

## Verification

The version gate compares trimmed text, so advance only `info.version`, from `1.182.0` to `1.182.1`. Reject duplicate keys in both documents and compare every parsed value and every raw token after restoring the old version in memory. Require identical generated WebShell bytes, passing consumer tests, formatting and version checks. The result is 950,568 bytes, 98,007 bytes below the 1,048,575-byte maximum, and no scalar-only object that fits the rule remains expanded. Recheck size and advance the version separately for any later API change.
