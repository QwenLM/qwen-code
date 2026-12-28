# Verify the `/export html` renderer size

Use this procedure when a change affects the JavaScript or CSS downloaded by a reader opening an exported transcript. The exported HTML contains the transcript envelope and references version-pinned JavaScript and CSS with integrity hashes. Measure the renderer assets and the HTML template separately.

## Choose the two revisions

Start at the root of a full checkout of the candidate revision. For a PR targeting upstream `main`, fetch the target and use the merge base as the comparison point. Substitute the upstream remote name if your clone calls it something other than `origin`. The commands below use a POSIX shell and assume the sibling directory does not already exist.

```sh
git fetch origin main
base=$(git merge-base HEAD FETCH_HEAD)
git worktree add --detach ../qwen-export-base "$base"
git rev-parse HEAD
git -C ../qwen-export-base rev-parse HEAD
```

For a release-to-release comparison, pass the chosen baseline commit or tag to `git worktree add`. Use the same Node.js version on both sides (Node.js 22 or later for the current tree). Install from each revision's lockfile in its own worktree. Run the following from the root of **each** worktree:

```sh
node --version
corepack pnpm --version
corepack pnpm install --frozen-lockfile
```

A normal install builds the workspaces during `prepare`. If that step was skipped, run `npm run build` from that root before measuring or running the tests. The document build consumes the built Web Shell transcript entry. For a local renderer comparison, leave the release-time `QWEN_EXPORT_RENDERER_*` overrides unset so the generated template points to the assets from that build.

## Measure the renderer

Run this block from each worktree root. Keep the two metafiles separate. The build prints its largest input groups, JS size, and extracted CSS size. Its warning and hard limit apply to the uncompressed JS. Read the thresholds from the [build at the revision under test](../../../packages/web-templates/src/export-html/build.mjs).

```sh
(
  cd packages/web-templates || exit 1
  EXPORT_HTML_METAFILE="$PWD/document-metafile.json" node src/export-html/build.mjs || exit 1
  cd src/export-html/dist || exit 1
  node --input-type=commonjs <<'NODE'
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { gzipSync } = require('node:zlib');
const html = readFileSync('document.html', 'utf8');
const tags = html.match(/<(?:link|script)\b[^>]*>/g) ?? [];
for (const name of ['export-transcript-document.js', 'export-transcript-document.css', 'document.html']) {
  const bytes = readFileSync(name);
  if (name !== 'document.html') {
    const tag = tags.find(tag => tag.includes('/' + name + '"'));
    const digest = createHash('sha384').update(bytes).digest('base64');
    if (!tag?.includes('integrity="sha384-' + digest + '"')) throw new Error('Integrity mismatch for ' + name);
  }
  console.log(name, 'raw:', bytes.length, 'gzip -9:', gzipSync(bytes, { level: 9 }).length);
}
NODE
)
```

Compare raw and gzip bytes for each asset across the two commits. The template size excludes the transcript data inserted during export. To compare final HTML sizes, export the same conversation in both revisions. For a size regression, compare the largest contributors in the two metafiles. From each worktree root:

```sh
(
  cd packages/web-templates || exit 1
  node --input-type=module -e '
    import { readFileSync } from "node:fs";
    import { analyzeMetafile } from "esbuild";
    console.log(await analyzeMetafile(readFileSync("document-metafile.json", "utf8")));
  '
)
```

Use the build's forbidden-input diagnostics alongside the reports. Inputs can include already bundled workspace entries, so their pre-minification sizes cannot be assigned directly to individual dependencies or added up to predict download size.

## Run the focused checks

From the root of each built worktree, run the Web Shell and CLI suites in their respective package directories. The Web Shell artifact tests read the built output. The CLI tests check the document envelope, renderer version and integrity metadata.

```sh
(cd packages/web-shell && npx vitest run client/build-artifact.test.ts client/shadowDom.test.ts)
(cd packages/cli && npx vitest run src/ui/utils/export/formatters/html.test.ts src/ui/utils/export/export-transcript-document.test.ts)
```

For a browser comparison, export the same conversation with a fenced code block, a Mermaid fence, a list and a math expression. Open each export with its matching renderer assets. The renderer URLs use the package version. An unpublished build can share that version with a published package whose asset bytes differ. In the browser test, intercept both requests and fulfill them with that worktree's JS and CSS, preserving their bytes and content types. Confirm both loads pass integrity checks before comparing the rendered transcript. Check the code text, readable Mermaid source, math layout, theme switching and browser console.

Record the two commit IDs, Node.js and pnpm versions, per-asset sizes and deltas, build warnings, and the test and browser results you actually observed. The [original size investigation](https://github.com/QwenLM/qwen-code/pull/11038) provides the history of the transcript-only entry point.
