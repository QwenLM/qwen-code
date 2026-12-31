# Preserving Git filename bytes in Grep fallbacks

[English](grep-fallback-path-bytes.md) | [简体中文](grep-fallback-path-bytes.zh-CN.md)

## Background and scope

The baseline is `2c1ab22412`. This design covers item 1 of [#17682](https://github.com/QwenLM/qwen-code/issues/17682) and the filename case in [#17679](https://github.com/QwenLM/qwen-code/issues/17679). [#17530](https://github.com/QwenLM/qwen-code/pull/17530) introduced the Git file list for fallback searches. [R2-6](https://github.com/QwenLM/qwen-code/pull/17530#discussion_r4601410703) recorded missed files with non-UTF-8 names. Item 2 received [system rg preference](https://github.com/QwenLM/qwen-code/pull/17698) and [macOS release signing](https://github.com/QwenLM/qwen-code/pull/19954). The report for item 3 splits the test token. The full literal is absent from the tracked baseline.

A user searches for `needle` in a Linux repository. The default configuration probes PATH `rg` first, then the bundled version. `Config` registers `GrepTool` when `tools.useRipgrep` is off or no probe succeeds. `LocalExecutionEnvironment` also constructs this tool directly. This design covers system grep and JavaScript after `git grep` fails and `git ls-files -z --cached --others --exclude-standard` succeeds. Git listing failure policy, non-Git searches, primary engines and their output parsing are separate concerns.

## Cause and behavior

`gitAwareFileList` decodes UTF-8 before splitting the list. The bytes `636166ff2e747874` of `caf<FF>.txt` become `caf�.txt`. On the Linux baseline, native `git grep` found the original and both forced fallbacks missed it. With a second file containing a literal U+FFFD, system grep searched that file twice and JavaScript also treated it as listed. A misattributed cache entry could grant read credit for a later write to the wrong file.

```mermaid
flowchart TD
  A["List contains caf&lt;FF&gt;.txt and caf�.txt"] --> B["Baseline decodes the entire list as UTF-8"]
  B --> C["Both entries name caf�.txt and the original is missed"]
  A --> D["Expected split on NUL and validate each path"]
  D --> E["Valid UTF-8 uses the existing batch or glob"]
  D --> F["Raw bytes use a file descriptor or a direct read"]
  E --> G["Each file matches once. Only the valid path enters the cache"]
  F --> G
```

## Design and constraints

1. Check the whole list for valid UTF-8. Keep the string fast path for a valid list. Split mixed lists on NUL and keep valid paths as strings. Retain relative bytes for invalid names, deduplicate by bytes and prefix the working directory bytes for the regular-file `lstat` check. Reuse a successful listing across both fallbacks so a second Git failure cannot widen scope. JavaScript still retries a failed first lookup. Preserve Git ignores, tool directory exclusions, cancellation checks and 1024-entry stat batches.
2. System grep batches ordinary paths within 128 KiB. Node re-encodes argv strings. Open each raw path and pass its descriptor as grep's stdin. Reuse `-E`, `--ignore-case`, `-e`, line numbers and existing diagnostic handling. Identify hits by the known raw path and ignore the stdin label. Failure to open an individual raw file marks the search incomplete, retains existing matches, and lets subsequent files run. Unexpected grep diagnostics trigger JavaScript recovery.
3. JavaScript walks ordinary paths with `globStream` and uses `allowedFiles.has` for list membership. On Linux, invalid names and a valid U+FFFD name can produce the same string repeatedly. Deduplicate only mixed lists by the actual path returned by the walk, preserving distinct case spellings. Read filtered raw paths directly with the same line matcher. Both strategies use `decodeAnsiCBytes` only for filtering to distinguish invalid bytes from U+FFFD. The JavaScript walk and raw-path filter share the parsed glob. The filter uses the glob library’s path matcher and excludes directory-only patterns. If a remaining parent traversal or a match requiring a trailing slash cannot be classified for a raw file, skip that file and mark the search incomplete. GNU grep ignores `--include` on stdin. Approximate GNU grep's include filter on raw paths by matching the full operand and its slash-delimited suffixes before opening. Wildcards can span directory separators, explicit slashes still match a separator, and braces and extglobs are disabled. Ordinary operands keep native grep matching. Complex character classes and platform-specific include behavior can still differ.
4. Check each raw path's parent directories during listing. On Linux, open the search root with `O_DIRECTORY | O_NOFOLLOW` and use `/proc/self/fd` to open each subdirectory and file relative to its parent. Refuse a symlink replacing the root or a subdirectory. Release each parent after opening its child. If procfs is unavailable, refuse that path and mark the search incomplete. The portable branch rechecks the root and parent directories, then compares the regular file’s device and inode before and after opening. A mismatch or unverifiable identity closes the descriptor and marks the search incomplete. The root and parent checks still have a concurrent replacement window. The descriptor guard applies to raw paths. Ordinary system grep operands retain the original path-based opening behavior. Both strategies open files read-only and set `O_NOFOLLOW | O_NONBLOCK` where available, verify a regular file, check cancellation before reading or launching grep and close handles in `finally`. Rejected inputs never trigger an unscoped scan.
5. Text results show hits and line numbers with a labeled non-UTF-8 hexadecimal path. Use absolute path bytes for multiple roots. Keep byte paths distinct from ordinary paths in grouping and deduplication. String APIs cannot safely address these files. Only ordinary paths enter `resultFilePaths`, the read cache and structured Code Mode matches. Model output and collapsed tool summaries indicate incomplete coverage. The stalled-tool guard excludes partial hits from complete-search evidence. A raw hit sets `truncated: true` in Code Mode. Output decoding in the primary `git grep` and `rg` engines has a separate path identity risk.

Each raw file costs at most one additional grep launch. Sequential execution bounds file descriptor use. Ordinary repositories incur no extra search processes. List processing scales linearly with total path bytes. Startup cost matters for many non-UTF-8 files. Passing a descriptor avoids shell expansion, additional dependencies and cancellation of a process tree.

## Acceptance

| Level                    | Input and entry point                                                                                                                      | Expected behavior                                                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Linux regression and CLI | Real Git repository, force `git grep` failure with and without system grep                                                                 | The content of `caf<FF>.txt` appears once. Adding valid `caf�.txt` gives one hit each. Ordinary files still match                                |
| Regression               | List includes an ignored directory, a symlink, a raw filename starting with a dash and different extensions                                | `*.txt` matches only in-scope text. Ignored content and link targets stay out. A leading dash is part of the name                                |
| Regression               | Raw file alone, no match, mixed hits and Code Mode                                                                                         | Text shows distinct hexadecimal paths. Ordinary paths remain traceable. Raw paths never credit another file. Structured output signals omissions |
| Regression               | Root and nested files, `*.txt`, `**/*.txt`, `./*.txt` and a literal U+FFFD                                                                 | Match common engine filters and distinguish legitimate names from raw paths                                                                      |
| Unit and integration     | Raw path beneath a search root or subdirectory replaced by a symlink, cancellation during open, system grep error and large ordinary lists | Exclude the link target, close descriptors, retain the successful listing, keep batch merging and the ordinary process count                     |
