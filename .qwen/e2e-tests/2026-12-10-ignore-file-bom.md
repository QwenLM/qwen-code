# File discovery with UTF-8 BOM ignore files

1. Create a temporary Git repository. In a subdirectory named `lib`, create files named `generated.txt` and `keep.txt`.
2. Save `lib/.gitignore` as UTF-8 with BOM, with `generated.txt` on its first line. Confirm `git check-ignore lib/generated.txt` prints that path.
3. Start Qwen Code in the repository. Enable `tools.listDirectory.enabled` and ask it to use `list_directory` on `lib`. Inspect the tool result. The baseline lists both text files; the fix only lists `keep.txt`.
4. Replace the nested ignore file's first rule with `!keep.txt`, preserving the BOM, and set the root `.gitignore` to `*.txt`. In a fresh session, list the same directory. The fix lists `keep.txt` and omits `generated.txt`, matching Git.
5. For the Qwen-specific parser, save a root `.qwenignore` as UTF-8 with BOM containing `# Build output` and `bundle.js` on separate lines. Create the files `# Build output` and `bundle.js`. In a fresh session, list the root. The file named after the comment is visible; `bundle.js` is ignored.

For the automated equivalents, run the following from `packages/core`:

```sh
npx vitest run src/utils/gitIgnoreParser.test.ts src/utils/qwenIgnoreParser.test.ts
```
