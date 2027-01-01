import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import { findUnexpectedImportMeta } from './import-meta-guard.mjs';
import {
  countSubstringOccurrences,
  evaluateDocumentRuntimeBudget,
} from './runtime-budget.mjs';
import { TRANSCRIPT_CSS_ENTRY_FILTER } from './transcript-css-entry.mjs';

const assetsDir = dirname(fileURLToPath(import.meta.url));
const srcDir = join(assetsDir, 'src');
const assetsDistDir = join(assetsDir, 'dist');
const generatedDir = join(assetsDir, '..', 'generated');
await mkdir(generatedDir, { recursive: true });

const documentTemplateModulePath = join(
  generatedDir,
  'exportTranscriptDocumentTemplate.ts',
);
const exportTranscriptMaxBlocks = 1_000;
const exportTranscriptMaxEnvelopeBytes = 32 * 1024 * 1024;
// Since #9812 the renderer is no longer inlined into each export: the document
// loads one version-pinned, SRI-protected asset from unpkg. That moved the cost
// rather than removing it — the same bytes are now downloaded the first time
// anyone opens an exported file, on a path that must fail closed, so the size
// still needs a ceiling. Mirrors the hard bundle-size assertions in
// packages/sdk-typescript/scripts/build.js.
// Before #11031 was fixed, the document entry imported the @qwen-code/web-shell
// package root and pulled the full interactive shell into that asset:
// 19,523,259 runtime bytes.
//
// A byte cap alone is a weak ratchet — it only catches growth, and only once
// it is large. The structural guard below (FORBIDDEN_DOCUMENT_INPUTS) is the
// real one: it names the module graphs that must never reach an export and
// fails with the reason. Keep both.
//
// Re-measure and lower these two constants after any change to the document
// entry's dependencies:
//   cd packages/web-templates && node src/export-html/build.mjs
// (the build prints `Document export renderer JS is N bytes`.)
//
// Since #11478 the web-shell component stylesheet is no longer inside the
// renderer JS: the build lifts the `__qwenWebShellCss` literal out into
// `export-transcript-document.css` (loaded via a <link>), so these constants
// budget the JS bundle alone — the asset a browser must download, parse and
// compile before the transcript renders. The CSS is a separate, parallel,
// year-cached asset and is logged rather than budgeted.
//
// Last measured at 1,931,934 bytes of JS with 2,332,167 bytes of CSS moved
// out, by the Lint & Static lane on main at cc9bb98847 — #12199 and #12050
// grew only transcript-reachable first-party code (the third-party input mix
// is unchanged) past the old 1,930,000 cap (#12295), so the budget follows
// the measurement. Before the split that lane measured the combined bundle at
// 4,133,282 bytes on main at c3023b3e6d — the measurement #11372 raised these
// two constants for, and which the CSS extraction superseded because the CSS
// it counted is no longer in the JS.
//
// The bundle pulls web-shell's built transcript entry, which carries the
// whole i18n table, so every string the Web Shell adds anywhere lands here.
// Measured for #12154 by building this bundle twice against the same tree,
// once with its dictionary and once with main's: 2,021,942 against
// 2,013,739, so +8,203 bytes for forty-two keys across two locales,
// which the cap above has room for. Both figures are local and both are
// higher than the lane's; it is the difference between them that is
// comparable, and the lane's absolute number is what these constants
// track.
//
// Keep the warning close to the measurement and the hard ceiling close above
// it: a cap left far above the measurement is a ratchet with enough slack for
// a whole dependency family to come back unnoticed.
// The baseline includes reader metadata and attachment-reference checks.
// A clean build of the CI merge tree at 71161df9, including current upstream
// Web Shell inputs, measures 2,154,340 injected JS bytes. Branch-only builds
// must not replace this measured shared-tree baseline with an older estimate.
// The expansion-preserving normalization adds 42 bytes to that merged build.
// The schema-version narrowing capture adds a further 8 bytes.
// Including the merged ChatSurface inputs, local builds and the CI merge tree
// both measure 2,155,023 injected JS bytes, with 2,428,500 bytes of CSS.
// Main CI then measured 2,156,327 on a0dced748e (run 45741862667), 2,156,357
// after #18437, 2,156,880 after #18009 and 2,157,683 after #18140 (build job
// 139890640548 on run 45814470900), which crossed the old 2,157,286 ceiling.
// #18140 adds nine sidebar and workspace-hooks keys to the EN and ZH-CN
// catalogs; the export entry inlines the whole table (see above), so none of
// that PR's component code reaches the document entry and the forbidden-input
// guard still passes. Independent same-toolchain A/B builds measured the
// scheduled-task branch transcript renderer at 2,160,446 bytes locally;
// merging the overload-indicator slice (#18054) adds the EN/ZH-CN overload
// catalog entries (+483 bytes), bringing the merged tree to 2,160,929 bytes
// (component CSS 1,911,270 bytes). The Web Shell /autofix-pr entry point
// EN/ZH-CN catalog entries (#18607) brought the merged tree to 2,165,146 bytes.
// Linux verification for #18756 (run 46420367551) measured 2,166,492 bytes on
// main 94ab4d9c and 2,168,029 with customizable artifact card actions merged.
// The Arabic catalog is inlined into this same document entry, and #18756's
// artifact-card actions land in the same bundle. A clean build of that merged
// tree measures 2,219,969 JS bytes (CSS 1,925,140, unbudgeted). Adding the
// direct Web Shell /pr command EN/ZH-CN catalog entries (12 keys; AR is
// interactive-stubbed) on top of origin/main (deed9f31837) measures 2,222,055
// JS bytes (CSS unchanged at 1,925,140); none of the new command module
// reaches the document entry and the forbidden-input guard passes. Adding
// consecutive background wakeup round folding, shell task identity/timing cues,
// and their EN/ZH-CN/AR catalog entries on merged origin/main (56a5c36cb29)
// measures 2,234,476 JS bytes (component CSS 1,929,608 bytes; third-party
// input mix unchanged and FORBIDDEN_DOCUMENT_INPUTS passes). House margins
// stay 713 / 1,713 (2,235,189 / 2,236,189).
// Main at 0155cf6e (run 46684028451) and PR #18765's merged tree (run
// 46689967545) both measure 2,186,081 injected JS bytes with 1,930,296 CSS
// bytes. The merged streaming-status and Chinese-coverage changes (#18703 and
// #18709) make this the shared-tree baseline; retain the derived 713 / 1,713
// byte warning and ceiling margins below.
// Two unrelated heads now measure 2,187,835 injected JS bytes (CSS 1,932,619)
// on the same merged tree: PR #18747's `Native Linux CLI boundary` run and
// PR #18992's `Build unit-test tree` run (2026-12-03T02:56Z and 03:05Z). That
// is 41 bytes over the derived ceiling but identical across both trees, so the
// baseline tracks the merged main measurement again instead of the older tree.
// Merging bc5ca4a32e8 with sidebar multiselect bulk-delete and select-all i18n
// keys (#18922, 8 keys; third-party input mix unchanged, component CSS
// unchanged at 1,932,619 bytes, FORBIDDEN_DOCUMENT_INPUTS passes) measures
// 2,189,651 injected JS bytes; retain the derived 713 / 1,713 byte warning and
// ceiling margins below.
// Managed WebShell user-shell status copy (#19560: `managed.userShell.timedOut`
// and `managed.userShell.exitCode` keys across en/zh-CN/zh-TW/ru/ar plus the
// managed-session message projection; third-party input mix unchanged,
// FORBIDDEN_DOCUMENT_INPUTS passes) measures 2,191,367 injected JS bytes;
// retain the derived 713 / 1,713 byte warning and ceiling margins below.
// Split View slice 1 i18n keys (10 `splitView.*` keys in the two eager
// catalogs statically inlined into `transcript.js`, `en` and `zh-CN` — `zh-TW`,
// `ru`, and `ar` stay lazy-loaded outside the transcript bundle; none of the
// Split View component code reaches the transcript entry, third-party input
// mix unchanged, FORBIDDEN_DOCUMENT_INPUTS passes) measured 2,193,140 injected
// JS bytes against its own base 7bdee4b1cb (#19878), the +1,773 over #19560
// being those keys plus the web-shell drift up to that base. After merging
// `bf3a00d2331` (#19849) the same tree measures 2,193,666 — the extra 526 bytes
// are that merge's own catalog keys, absorbed by the existing margin, so that
// change deliberately left the constant at its own measurement.
// Streaming cross-session search (ten `sidebar.search*` keys across
// en/zh-CN/zh-TW/ru/ar, two of them interpolating functions) measured
// 2,193,421 injected JS bytes on a local Node 26 build, +2,054 over the
// previous measurement. The document entry inlines the EN and ZH-CN
// catalogs wholesale, so catalog keys reach it even though the transcript
// renderer never reads them; no component code is added to the entry, the
// forbidden-input guard passes and the third-party input mix is unchanged.
// Merging main bf3a00d2331 (#19849) moved that build to 2,193,947, +526, and
// merging again to 7bc6b70b1c6 (#19866, #19747, #19877) to 2,194,013, a further
// +66. Merging ca882345219 brings Split View slice 1 (#19884) into the same
// tree, and the two changes' keys together measure 2,194,945 injected JS bytes
// (component CSS 1,943,644) — +932 over this change's previous merged figure,
// which is Split View's own contribution. The constant therefore tracks the
// merged measurement rather than either change's own figure. Merging main
// d891a1c9165 (searchable-text projection cache #19908 and the rest of that
// batch) measures 2,195,120 injected JS bytes, a further +175.
// Retain the derived 713 / 1,713 byte warning and ceiling margins; the
// install/Node spread this file already tracks may move the lane figure.
// Main 6467eef0e0bb (CI run 48806168725) measures 2,194,876 JS bytes,
// 23 above the previous ceiling, after the forbidden-input guard passes.
// Re-track that measurement with the existing 713 / 1,713 byte margins.
// Both changes' catalog keys now share one tree, so this constant tracks the
// merged measurement rather than either side's own change's figure.
// Same merged tree at a26e5c3f13b, measured on this host's Node 26 build;
// the earlier ledger rows pin CI build lanes where available, so the next
// reference-build lane measurement is the portable figure for this head.
// PR link view catalog keys (`prLinks.*` across EN and ZH-CN) plus main drift
// up to 20ff43fe8c measure 2,198,189 injected JS bytes on Node 22 with no
// transcript component additions and the forbidden-input guard passing.
// Merging main 24ca329d1ad3 measures 2,197,686 JS bytes on main alone
// (116 below the prior 2,197,802 ceiling) and 2,197,844 JS bytes (+158 from
// Markdown.tsx streaming PlainMarkdownTable wiring; component CSS 1,956,412)
// identically on local Node 26.12.1, container Node 22.23.5, and CI Node
// 22.24.0 (run 49085853395), with identical third-party inputs and
// FORBIDDEN_DOCUMENT_INPUTS passing. Re-track with the same 713 / 1,713 margins.
// Merging main 58e41ceba2 measures 2,196,340 injected JS bytes on Node 22
// (component CSS 1,956,655), +574 over main alone (2,195,766, same CSS) from
// the prLinks catalog keys inlined into EN and ZH-CN; this batch's table
// fullscreen and App.tsx skill-helper changes are interactive-only and stay out
// of the document entry. FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the
// same 713 / 1,713 margins.
// Merging main 4e95c91326 measures 2,197,283 injected JS bytes on Node 22
// (component CSS 1,958,356), +574 over main alone (2,196,709, same CSS) from
// the prLinks catalog keys inlined into EN and ZH-CN. The +943 rise over the
// prior 2,196,340 baseline is main's own drift since 58e41ceba2, not this PR.
// FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same 713 / 1,713 margins.
// Merging main 04c6615483 (including #20220) plus the localized PR-link
// lifecycle, mergeable, row-kind, and trustedCiBotLogin EN/ZH-CN catalog keys
// measures 2,201,173 injected JS bytes on Node 22 (component CSS 1,958,479),
// +2,530 over main alone (2,198,643, CSS 1,958,414), with zero transcript
// component additions and FORBIDDEN_DOCUMENT_INPUTS passing. Re-track with the
// same 713 / 1,713 margins.
// Merging main 04c661548333 (through #20220, #20330, #20400) with S4/S5
// (`ContextUsageMessage.tsx` optional-field/window-known guards; Usage & Time
// and Managed interactive modules stay transcript-stubbed) measures 2,198,743
// JS bytes on Node 22.23.4 x64 (+899 B vs the 2,197,844 baseline above,
// crossing the prior 2,198,557 warning threshold by +186 B; component CSS
// 1,958,414, separate), with identical third-party inputs and
// FORBIDDEN_DOCUMENT_INPUTS passing. Re-track with the same 713 / 1,713 margins.
// Sub-session stack view + base + lifecycle merged onto main 81b256a5e1.
// Main alone measured 2,197,844 JS bytes (its row below); the merged tree
// measures 2,198,703 on this host's Node 22.23.3, component CSS 1,958,696.
// The +859 is the catalog store's session-scoped workspace-page peek plus the
// stack catalog keys that survive the transcript stub — all stack view and
// lifecycle copy stays behind the stub. Re-tracked to the merged measurement
// with the same 713 / 1,713 byte margins; re-measure in CI before trusting it.
// Merging main 093cea32b9 (which carries #20296's sub-session stack, #20370's
// CI fixture split and #20424's ratchet pin correction) into this PR-link
// branch measures 2,201,233 injected JS bytes on Node 22 (component CSS
// 1,958,761): +60 over this branch's prior 2,201,173 and +2,530 over the
// 2,198,703 that #20296 recorded for its own merge. Main alone was not
// re-measured this round, so those two deltas are against the parents'
// recorded rows, not a fresh main-only build. The conflict here was adjacent
// ledger rows plus the pin; both rows are kept and the pin follows the
// measurement. FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713 margins.
// The automated main merge d0a7dd2272 brought #20322's composer status row and
// #20368's Vite gzip scoping on top of 093cea32b9 and kept the pin above
// without re-measuring. Re-measured on that merge: 2,201,591 injected JS bytes
// on Node 22 (component CSS 1,959,420), +358 over the 2,201,233 row above.
// That sat inside the 713 warning margin, so the gate stayed silent while the
// pin drifted below the real figure; re-tracking restores the margin instead
// of spending it. Main alone was not re-measured. FORBIDDEN_DOCUMENT_INPUTS
// passes. Same 713 / 1,713 margins.
// Merging main df70e3c5edd9 (#20402 tab-close recency mirror, #20296 stacked
// sub-session worktrees) into S4/S5 measures 2,198,803 JS bytes on Node
// 22.23.4 x64 (component CSS 1,958,696, separate), +100 over main's own
// 2,198,703 row above — that row was measured on Node 22.23.3, so the split
// carries the install spread this ledger already tracks. Third-party inputs
// are identical and FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same
// 713 / 1,713 margins.
// Merging main fa3d9413cd32's upstream side (through #20322 composer status row,
// #20392 Session head liveness, #20441 git-worktree wire types) measures
// 2,199,161 JS bytes on the same Node 22.23.4 x64 (component CSS 1,959,355,
// separate), +358 over the row above. The cache-coverage adapter change adds
// no bytes: Managed interactive modules stay transcript-stubbed. Third-party
// inputs are identical and FORBIDDEN_DOCUMENT_INPUTS passes.
// Main 270bb760ac measures 2,198,643 JS bytes (CI run 49137140822). Managed
// tool-card details (#20386: missing-data notes, the edit/write text fallback
// and two catalog keys) add 1,414: 2,197,239 against 2,198,653 on base
// cb47df9f43 (CI runs 49076204862 and 49137421770); merged onto main
// 87934284a4 the tree measures 2,200,057 (CI run 49199111404). Main
// e6d3557045 alone measures 2,198,703 and the merged tree 2,200,117, the same
// +1,414, locally on Node 22.22.2 with FORBIDDEN_DOCUMENT_INPUTS passing.
// Re-track with the same 713 / 1,713 margins.
// Merging main 7c4d944c0f (#20386 Managed tool-card details, #20395 pooled MCP
// instructions) into this branch measures 2,203,005 injected JS bytes on Node
// 22 (component CSS 1,959,420): +1,414 over the 2,201,591 row above, which is
// exactly the +1,414 that #20386 recorded for itself, so the rise is main's
// and not this PR's. Unlike the previous row this one is not merely fidelity:
// the old pin put the warning threshold at 2,202,304 and the build did warn,
// leaving only 299 bytes under the 2,203,304 hard gate. Re-tracking clears the
// warning and restores the margin. The conflict was adjacent ledger rows plus
// the pin; both sides' rows are kept. Main alone was not re-measured.
// FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713 margins.
// Round-3 review fixes on top of 8998623f64 measure 2,203,067 injected JS bytes
// on Node 22 (component CSS 1,959,420, unchanged): +62 over the row above. The
// whole rise is the one new catalog key `prLinks.role.review`, which the
// bundled renderer carries twice (en and zh-CN): deleting just those two
// entries measures exactly 2,203,005 again, so every other change here — the
// dialogs, the navigation hook, the App wiring — contributes zero bytes.
// Fidelity only, no red/green power: with the old
// pin the warning threshold was 2,203,718, so the build printed no warning and
// exited 0. Re-tracking restores the margin rather than spending it. Main alone
// was not re-measured. FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713.
// Merging main 3c40fb03a6 measures 2,140,244 injected JS bytes on Node 22
// (component CSS 1,935,331): main shrank the renderer by 62,823 JS and 24,089
// CSS bytes, and did not touch this file. The old pin sat that far ABOVE the
// measurement, so it granted unused headroom instead of tracking it; the
// warning only fires above the pin, hence no red/green power either way.
// Re-tracking keeps the margin meaningful. FORBIDDEN_DOCUMENT_INPUTS passes.
// Same 713 / 1,713 margins.
//
// PR #20444 (compact mobile turn headers merged onto main 7c4d944c0fe0):
// single-path monochrome category icons, narrow two-row TurnCollapseLabel with
// right-aligned duration and cache-percentage tokens, structured tool summary
// entries, and zh-CN compact tool labels (interactive trajectory compact
// strings stay behind trajectory/window-messages.transcript-stub.ts) measure
// 2,205,153 JS bytes identically on host Node 26.12.1 and container Node
// 22.23.5, with identical third-party inputs and FORBIDDEN_DOCUMENT_INPUTS
// passing. Re-track with the same 713 / 1,713 margins.
// Merging main 77b7fea67e (#20444 compact turn headers, #20379 branch-badge
// width) on top of the 3c40fb03a6 shrink above measures 2,144,922 injected JS
// bytes on Node 22 (component CSS 1,938,943): +4,678 JS and +3,612 CSS over the
// row above, both from main's two styling commits. Both sides' ledger rows are
// kept — main's #20444 row was taken against 7c4d944c0fe0, before the shrink
// this branch already carries, so neither parent's number describes the merged
// tree. This re-track is required, not fidelity: with the pre-merge pin the
// hard ceiling was 2,141,957 and the build FAILED with exit 1 ("expected <=
// 2141957"), while main's 2,205,153 pin would have passed silently and granted
// 60,231 bytes of unused headroom. Both arms measured. Main alone was not
// re-measured. FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713 margins.
// Merging main 16171eb9385b into S4/S5 measures 2,137,482 JS bytes on Node
// 22.23.4 x64 (component CSS 1,935,266, separate), 62,635 below the row above.
// The drop is upstream's, not a shrinking change here: #20361 renders MCP and
// task status cards from saved snapshots, so the transcript entry no longer
// pulls the daemon React runtime whose provider guards the previous rows still
// carried. Reverting this branch's whole net delta on the same host and install
// measures main alone at 2,137,382, so S4/S5 contribute +100. Third-party inputs
// are identical and FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same
// 713 / 1,713 margins.
// Merging main 7fba97e39b26 (through #20461's diff-scoped TS file-size guard)
// measures 2,137,568 JS bytes on the same Node 22.23.4 x64, component CSS
// unchanged at 1,935,266. The +86 is main's own: of those eleven commits only
// three lines reach this bundle (the transcript-loaded zh-CN/zh-TW catalogs and
// toolFormatting), and this branch's files are unchanged since the row above.
// Third-party inputs are identical and FORBIDDEN_DOCUMENT_INPUTS passes.
// Merging main 77b7fea67ec6 (#20444 compact turn headers, #20379 branch badge
// polish, #20486 cached Managed tool details) measures 2,142,430 JS bytes on the
// same Node 22.23.4 x64, component CSS 1,938,878. The +4,862 JS / +3,612 CSS is
// main's own: this branch's content is unchanged across the measurement, and
// every line the merge touched in the two transcript-loaded zh catalogs equals
// main's addition line for line. Third-party inputs are identical and
// FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same 713 / 1,713 margins.
// Merging main d6c3fd66f0 (#20429 chat-record loading, #20309 Managed usage
// panels, #20521/#20515/#20517 CI and test hygiene, #20487/#20472/#20503
// web-shell fixes, #20479 hosted harness leases, #20474/#19824 cli barrel and
// session-reference work) on top of 77b7fea67e measures 2,145,223 injected JS
// bytes on Node 22 (component CSS 1,938,943, unchanged): +2,793 JS over the
// 2,144,922 row above. Main alone was not re-measured. This re-track is
// required, not fidelity: main's own 2,142,430 pin put the hard ceiling at
// 2,144,143 and the merged build FAILED with exit 1 ("expected <= 2144143");
// re-tracking to the measurement clears it. Both sides' ledger rows are kept.
// FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713 margins.
// Merging main 575070c67b (#20535/#20505 and the web-shell work since
// d6c3fd66f0, which added 105 catalog lines to EN/ZH-CN) with the restart
// recovery dismissal keys (four keys in the EN and ZH-CN catalogs inlined into
// the document entry) measures 2,148,021 injected JS bytes on Node 22.23.4 and
// Node 26.12.1 (component CSS 1,948,296). RestartRecoveryPanel code
// remains outside the document entry and FORBIDDEN_DOCUMENT_INPUTS passes.
// Re-track with the same 713 / 1,713 margins.
// Merging main 575070c67bb6 on top of d6c3fd66f0 measures 2,147,502 injected
// JS bytes on Node 22.23.4 x64 (component CSS 1,948,296): +2,279 JS over the
// 2,145,223 row above, all main's own. This branch touches no
// web-templates/transcript file and none of its changed web-shell identifiers
// reach the unminified transcript entry, so it contributes 0 bytes. Main alone
// was not re-measured. This re-track is required, not fidelity: main's own
// 2,145,223 pin put the hard ceiling at 2,146,936 and the merged build FAILED
// with exit 1 ("expected <= 2146936"); re-tracking to the measurement clears
// it. FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713 margins.
// Merging main f5f4cfb6eb57 (#20617/#20440/#20312/#20332/#20495/#20377/#20575)
// on top of the 575070c67b row above plus this PR's restart-recovery dismissal
// keys measures 2,148,081 injected JS bytes on Node 22.23.4 x64 (component CSS
// 1,962,298): +579 JS over the 2,147,502 main row (+519 from the four
// dismissal keys in the EN/ZH-CN catalogs inlined into the document entry and
// +60 from main's seven incoming commits since 575070c67b). RestartRecoveryPanel
// code remains outside the document entry and FORBIDDEN_DOCUMENT_INPUTS passes.
// Re-track with the same 713 / 1,713 margins.
// Merging main 24aab3c1e4 (#20575 and the web-shell/table-controls drift since
// d6c3fd66f0) plus this contrast/typography slice measures 2,147,506 injected
// JS bytes on Node 22.23.4 x64 (component CSS 1,954,642, separate; +15,699 CSS
// over the d6c3fd row above from the slice's scaled-typography CSS and main's
// merged table controls). The +2,283 JS over that row is main's drift: this
// slice changes no production JS/TS and the stylesheet is lifted out before
// the JS budget check, so its CSS contributes zero renderer-JS bytes.
// Third-party inputs are unchanged (first-party 2,133,695, lucide-react
// 1,574,512, katex 601,340, react-dom 545,403) and FORBIDDEN_DOCUMENT_INPUTS
// passes. Re-track with the same 713 / 1,713 margins.
// Merging main 8cd4d89b76e3 (#20332 hidden-skill opacity, #20495 daemon perf
// trim, #20377 managed kill, #20575 effort tiers, #20572 auth enforcedType,
// #20580 stream timer arming, #20493 hook terminalSequence) on top of
// fa1c00a68924 with the trajectory branch measures 2,150,380 injected JS bytes
// on this host's full build (component CSS 1,949,531), unchanged from the
// fa1c00a68924 row and +2,878 over main's 2,147,502 row; the
// FORBIDDEN_DOCUMENT_INPUTS guard passes and the third-party input mix is
// unchanged. Re-track the merged measurement and retain the derived 713 /
// 1,713 byte warning and ceiling margins.
// Merging main 96f6b408b4e0 (#20579 export budget re-track, #20139 trajectory,
// #20587 PR watch trim, #20591 polling/ETag trim) on top of f5f4cfb6eb57 plus
// this PR's restart-recovery dismissal keys measures 2,149,676 injected JS
// bytes on Node 22.23.4 x64 (component CSS 1,963,699), 704 below the 2,150,380
// row above because that row was measured on the unmerged trajectory branch.
// The four dismissal keys remain this PR's only delta in the inlined EN/ZH-CN
// catalogs; RestartRecoveryPanel code remains outside the document entry and
// FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same 713 / 1,713 margins.
// Merging main 96f6b408b4e0 on top of the 8cd4d89b76e3 row measures
// 2,149,421 injected JS bytes on Node 22.23.4 x64 (component CSS 1,964,180),
// including this Care Mode branch's 264 JS bytes of stable attribute hooks
// while all Care Mode CSS, copy, attribute and prop stay out of the transcript
// entry. Merging main f9537b888cad on top of that row (#20403 spreadsheet
// preview, #20481 async user questions, #20516 turn-header follow-ups) measures
// 2,150,486 injected JS bytes (component CSS 1,966,113). Re-track to the actual
// merged measurement with the same 713 / 1,713 margins.
// Merging main c1712087323f on top of that row with the manual-compression
// feedback branch measures 2,153,171 injected JS bytes on Node 22.23.4 x64
// (component CSS 1,968,647); the FORBIDDEN_DOCUMENT_INPUTS guard passes. The
// branch's compression feedback copy is stubbed out of the transcript entry and
// its token-formatter change is byte-neutral, so the growth is main's.
// Merging main e0a7ef43fe1b (#20670 keeps the manual recap card out of the HTML
// export renderer) measures 2,151,353 injected JS bytes on Node 22.23.4 x64
// (component CSS 1,968,647). Re-track to the actual merged measurement with
// the same 713 / 1,713 margins.
// Merging main 83564220fab5 (#20631 workspace session pagination) measures
// 2,149,541 injected JS bytes on Node 22.23.4 x64 (component CSS 1,978,117).
// Re-track to the actual merged measurement with the same 713 / 1,713 margins.
// Merging main 3e4c2df18843 (#20632 smoke shortening, #20376 read-aloud TTS,
// #20657 arrow-key scrolling, #20544 managed OTEL, #20455 Care Mode, #20524
// previews, #20560 visuals, #20598 barrel-import wave 3, #20638 stabilization)
// on top of the 96f6b408b4e0 + dismissal-keys row measures 2,151,539 injected
// JS bytes on Node 22.23.4 x64 (component CSS 1,967,718), +1,053 over the
// 2,150,486 row above (main's 37 incoming commits plus this PR's four dismissal
// keys in the inlined EN/ZH-CN catalogs; RestartRecoveryPanel code remains
// outside the document entry). FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 /
// 1,713 margins.
// Merging main 41a636d24b95 (76 commits including #20459 tool_result envelope,
// #20500 ACP caching, #20601 autofix scheduler, #20631 paging ceiling,
// #20695 lazy pages, #20704 grouped settings and the release bumps) on top of
// the 3e4c2df18843 row plus this PR's dismissal keys measures 2,149,997
// injected JS bytes on a Node 22.23.4 / 26.12.1 full workspace build (component
// CSS 1,976,360), 1,542 below the 2,151,539 row because main's lazy loading of
// Managed and secondary pages reduced the transcript inputs. The PR merge-commit
// CI run measured 2,153,297 against its older base; this row is the current
// merged-tree measurement. The four dismissal keys remain this PR's only delta
// in the inlined EN/ZH-CN catalogs; RestartRecoveryPanel code stays outside the
// document entry and FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713 margins.
// Merging main c1712087323fe measures 2,153,108 injected JS bytes (component
// CSS 1,968,792). This is main's own growth, not this branch's: main's own push
// run 49473119511 (head c1712087323fe) fails the same gate with the identical
// 2,153,108 / ceiling 2,152,199, and this branch's unminified
// web-shell/dist/transcript.js contains none of the PR's identifiers, so it
// contributes 0 bytes. Re-track to the measurement with the same 713 / 1,713
// margins; the prior ledger rows are kept.
// Merging main d987c59ed4c3 on top of that row with the
// session-external-records branch measures 2,153,436 injected JS bytes
// (component CSS 1,988,057, byte identical to main's own build of the same
// base), +1,750 over main's 2,151,686. The growth is this branch's extension
// of parseQwenAgentMessageMeta in @qwen-code/sdk-protocol/session-agents: the
// three bounded validators for the new _meta.qwenAgentMessage fields
// (parseFiniteTimestamp, parseAgentMessageUsage, parseRemoteTarget) and their
// allowlist spreads are called from the parser the document entry already uses
// to render agent turns, so they are reachable and cannot be shaken out. Only
// first-party input grows (2,149,722 -> 2,153,724); the third-party mix is
// unchanged (lucide-react 1,574,512, katex 601,340, react-dom 545,403) and no
// FORBIDDEN_DOCUMENT_INPUTS violation is reported. Re-track to the actual
// merged measurement with the same 713 / 1,713 margins.
// Merging main 8bc317c6b625 on top of the table readability slice (which adds
// the 5-locale markdownTable.readability.cellDialogTitle key and the
// table-value-format module) measures 2,153,787 injected JS bytes on Node
// 22.23.4 x64 (component CSS 1,969,505). Re-track to the merged measurement
// with the same 713 / 1,713 margins so the hard ceiling clears.
// Merging main 5091f3fd2d7c on top of the manual-compression feedback branch
// measures 2,153,702 injected JS bytes on Node 22.23.4 x64 (component CSS
// 1,981,552); the FORBIDDEN_DOCUMENT_INPUTS guard passes. Re-track to the
// actual merged measurement with the same 713 / 1,713 margins.
// Merging main bb2af3d31e61 (#20775/#20346/#20770/#20730/#20074 and the table
// readability slice) on top of the 41a636d24b95 + dismissal-keys row plus this
// PR's restart-recovery dismissal keys measures 2,154,158 injected JS bytes on
// a Node 26.12.1 full workspace build (component CSS 1,981,932), +371 over the
// 2,153,787 main row above. The four dismissal keys remain this PR's only delta
// in the inlined EN/ZH-CN catalogs; RestartRecoveryPanel code stays outside the
// document entry and FORBIDDEN_DOCUMENT_INPUTS passes. Same 713 / 1,713 margins.
// Merging main db93ab93a7a0 on top of the cancel-reason branch: the pinned
// merge tree over base 5091f3fd2d measures 2,155,837 injected JS bytes on CI
// Node 22.23.4 x64 (component CSS 1,981,697, unchanged from that base row),
// +2,198 over main's own 2,153,639 there — six new turn.stopped* keys in the
// three catalogs the document entry inlines (EN, ZH-CN and AR; zh-TW and RU
// are transcript-stubbed) plus the transcript-reachable promptCancellation
// normalizer. Main has since measured 2,153,709 at b587564a74 (+70, and
// db93ab93a7a0 touches only packages/core, which the transcript entry does
// not import), so this merged tree projects to 2,155,907, inside the
// re-tracked ceiling. Re-track with the same 713 / 1,713 margins.
// Merging main 5b4208fb461c on top of the manual-compression feedback/cancel
// branch measures 2,156,892 injected JS bytes on Node 22.23.4 x64 (component
// CSS 1,989,117); the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides'
// ledger rows are kept (this branch's 5091f3fd2d7c row and main's db93ab93a7a0
// cancel-reason row); neither parent's number describes the merged tree, so
// re-track to the actual merged measurement with the same 713 / 1,713 margins.
// Reconciling this branch (+1,750 measured bytes from parseQwenAgentMessageMeta
// validators) onto main's 2,155,837 baseline yields 2,157,587; re-track with
// the same 713 / 1,713 margins.
// Merging main 027e75719901 (#20809 session external records, #20886 serve guide
// split, #20907 web fetch system prompt) on top of the 5b4208fb461c row measures
// 2,158,642 injected JS bytes on Node 22.23.4 x64 (component CSS 1,989,117,
// unchanged from that row); the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both
// sides' ledger rows are kept, and neither parent's pin describes the merged
// tree, so re-track to the actual merged measurement with the same 713 / 1,713
// margins.
// Merging main 6ec4a58d9188 (including db93ab93a7a0 and the web-shell/serve
// changes from #20764/#20813/#20458/#20460/#20713/#20726/#20845/#20841) on top
// of that cancel-reason row plus this PR's restart-recovery dismissal keys
// measures 2,156,563 injected JS bytes on both Node 22.23.4 and 26.12.1
// (component CSS 1,989,262), +726 over the 2,155,837 row above. Re-track with
// the same 713 / 1,713 margins.
// Reconciling this branch (+1,750 measured bytes from parseQwenAgentMessageMeta
// validators) onto main's 2,155,837 baseline yields 2,157,587; re-track with
// the same 713 / 1,713 margins.
// Merging main 304ac586d181 (#20809 external-records, #20810 sub-sessions,
// #20623 web-shell PR entries, #20033 session tree, #20865 embedder APIs,
// #20896/#20907/#20884/#20890/#20838/#20888) on top of the 6ec4a58d9188 row
// plus this PR's restart-recovery dismissal keys measures 2,159,098 injected
// JS bytes on both Node 22.23.4 and 26.12.1 (component CSS 1,989,262), +2,535
// over the 2,156,563 row above. Re-track with the same 713 / 1,713 margins.
// Merging the model-hover-effort branch on top of that baseline measures
// 2,159,505 injected JS bytes (+1,918 bytes from the added reasoning.effort.*
// keys in the EN/ZH-CN/AR i18n catalogs inlined into transcript; third-party
// inputs unchanged and FORBIDDEN_DOCUMENT_INPUTS passes). Re-track with the
// same 713 / 1,713 margins.
// Merging main ad44566a9327 (43 commits: model hover card #20916, mobile Live
// Voice #20914, PR fix suggestions #20862, light-mode separation #20883/#20911,
// serve package split #20917/#20945) on top of the 027e75719901 row measures
// 2,159,696 injected JS bytes on Node 22.23.4 x64 (component CSS 1,992,877);
// the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger rows are kept
// and neither parent's pin describes the merged tree, so re-track to the actual
// merged measurement with the same 713 / 1,713 margins.
// Merging main 93a7bbdb7732 (6 commits: lossless transcript compaction #20463,
// recap reuse #20815, archive ledger + Arabic i18n #20938, task-notification
// XML filter #20818) on top of the ad44566a9327 row measures 2,159,710 injected
// JS bytes on Node 22.23.4 x64 (component CSS 1,994,472); the
// FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger rows are kept, so
// re-track with the same 713 / 1,713 margins.
// Merging main a74776e471e9 (9 commits since 1cd97e9955dc: manual compression
// retry and API error detail #20773, daemon cleanup controls #20965, daily
// usage history #20951, workspace default model split #20715, autofix fleet
// audit #20959, shared symlink guard #19665) on top of the 93a7bbdb7732 row
// measures 2,159,770 injected JS bytes on Node 22.23.4 x64 (component CSS
// 1,994,472); the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger
// rows are kept, so re-track with the same 713 / 1,713 margins.
// Merging main 6da4f8700606 (context-usage popover pinning and compression
// focus instructions #20565) on top of the a74776e471e9 row measures 2,159,830
// injected JS bytes on Node 22.23.4 x64 (component CSS 1,994,472); the
// FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger rows are kept, so
// re-track with the same 713 / 1,713 margins.
// Merging main 775bbd39b7e7 (the 2,159,505 model-hover-effort row) on top of
// the 2,159,098 row plus this PR's restart-recovery dismissal keys measures
// 2,160,152 injected JS bytes on both Node 22.23.4 and 26.12.1 (component CSS
// 1,994,617), +647 over the 2,159,505 row above. The four dismissal keys
// remain this PR's catalog delta in the document entry and
// FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same 713 / 1,713 margins.
// Merging main 93a7bbdb7732 (#20818 task-notification XML filter, #20938
// archive compaction + Arabic i18n, #20952 lock trims, #20463 transcript
// compaction) on top of the 2,159,505 row plus this PR's restart-recovery
// dismissal keys measures 2,160,166 injected JS bytes on both Node 22.23.4 and
// 26.12.1 (component CSS 1,994,617), +14 over the 2,160,152 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main e2631c33d809 (6 commits: sub-session grouping and batch
// follow-ups #20816, follow-up previews #20984, desktop model picker fit
// #20948, managed-agent read/perf trims #20931/#20960/#20967, restart-recovery
// dismissal #20421) on top of the 6da4f8700606 and 93a7bbdb7732 rows measures
// 2,160,349 injected JS bytes on Node 22.23.4 x64 (component CSS 1,994,589);
// the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger rows are kept,
// so re-track with the same 713 / 1,713 margins.
// Merging main 4286663ed994 (26 commits up to #20942, including the
// auto-compaction settings entry #18904, daemon issue navigation #20966,
// model-picker follow-ups #21009/#21011/#21020, managed creation pins #20972,
// and serve/CLI refactors) on top of the e2631c33d809 row measures 2,159,103
// injected JS bytes on Node 22.23.4 x64 (component CSS 1,994,529); the
// FORBIDDEN_DOCUMENT_INPUTS guard passes. The decrease is main's transcript
// tree-shaking of welcome/model keys in #18904 partly offset by new keys. Both
// sides' ledger rows are kept, so re-track with the same 713 / 1,713 margins.
// Merging main ae051f74c5d9 (4 commits: background shell chip #20756, mobile
// model sheet reveal #20849, model vendor icons #20994, managed writer fix
// #21030) measures the same 2,159,103 injected JS bytes on Node 22.23.4 x64
// (component CSS 1,994,529); those changes stay outside the transcript entry
// and the FORBIDDEN_DOCUMENT_INPUTS guard passes. Pin unchanged.
// Merging main 0556a31d3d8d (thinking-effort tooltip removed, disabled
// reasoning labels hidden) plus the S2 user-shell card fixes measures
// 2,167,514 injected JS bytes on Node 22.23.4 x64 (component CSS 1,998,917),
// tracked with the same 713 / 1,713 margins.
// Merging main 75332ba3ea3a (11 commits: ! command result card #20566, long
// session continuation #20837, browser appearance settings #21049, compact
// sidebar brand #20998, sidebar activity indicators #20980, chat history page
// size #21023, neutral tool failures #21027, PR suggestion follow-ups #20961,
// CLI image renderer injection #21055, core approval denials #21052/#21045)
// on top of this PR's compression feedback/cancel work measures 2,169,224
// injected JS bytes on Node 22.23.4 x64 (component CSS 2,005,927), +1,710 over
// main's 2,167,514 pin; the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both
// sides' ledger rows are kept, so re-track with the same 713 / 1,713 margins.
// Rebased onto main f72a1b0d0158 (after #20961 and #21061) with desktop icon
// turn headers and TurnSummaryTooltip stubbed out of transcript mode measures
// 2,170,010 injected JS bytes (component CSS 2,008,138; third-party input mix
// unchanged, forbidden-input guard passes). Re-track with the same 713 / 1,713
// margins.
// Merging main 4db6d30716b5 (including #21083 desktop icon turn headers with
// its transcript-mode stubs) onto the parent-session sender marker (PR #20956:
// sender pill/lineage icon, user.sentFrom* catalogs, catalog-revision
// invalidation and host-injected sender-navigation gate; the catalog lookup
// stays on the host so the store never enters transcript.js) measures
// 2,172,919 injected JS bytes (component CSS 2,010,433), +2,909 over the
// 2,170,010 row above. Re-track with the same 713 / 1,713 margins.
// Merging main 04afd39b7e6d (Channels hub transcript stubs, Strict Watch and
// Fix, serve i18n relocation) onto the 4db6d30716b5 row plus this PR measures
// 2,168,587 injected JS bytes (component CSS 2,010,433), -4,332 under the
// 2,172,919 row above. Re-track with the same 713 / 1,713 margins.
// Merging main 4db6d30716b5 (the 2,170,010 row plus main's own growth since
// f72a1b0d0158, which measures 2,170,686 injected JS bytes on Node 26.12.1,
// component CSS 2,009,288) with this PR's CJK-aware bare-URL boundary plugin
// inlined into the managed-session export entry measures 2,173,789 injected
// JS bytes on Node 26.12.1. Re-track with the same 713 / 1,713 margins.
// Merging main up to 5d89fe194a9c plus the model-retry visibility UI and its
// five locale catalogs (including the Channels activity-log transcript stubs)
// measures 2,170,188 injected JS bytes on Node 22.23.4 (component CSS
// 2,009,288). Re-track with the same 713 / 1,713 margins.
// Merging main up to 31cac98697a2 (Watch and Fix transcript folding, OAuth
// re-login, and the dialog scaling ratchet) plus the model-retry visibility UI
// and its five locale catalogs measures 2,170,740 injected JS bytes on Node
// 22.23.4 (component CSS 2,009,288). Re-track with the same 713 / 1,713
// margins.
// Merging main 4c2fcd2aeec5 (including #21113 CJK-aware bare-URL boundary
// plugin, #20937 daemon perf, #21098 worktree initialCwd) onto the
// 04afd39b7e6d Channels-stub baseline plus this PR measures 2,171,690
// injected JS bytes on Node 26.12.1 (component CSS 2,010,433), +3,103 over
// the 2,168,587 row above — the CJK plugin's delta (the 2,173,789 row was
// measured before the #21108 Channels-hub transcript stubs). Re-track with
// the same 713 / 1,713 margins.
// Merging main e5bff6465cfe (including #21015 Watch and Fix command
// summarization and unchanged-check folding) onto the 4c2fcd2aeec5 row plus
// this PR measures 2,172,242 injected JS bytes on Node 26.12.1 (component CSS
// 2,010,460), +552 over the 2,171,690 row above. Re-track with the same
// 713 / 1,713 margins.
// Merging main c210e107072f (retry controls #20989, follow-up suggestion
// editing #21124, Care Mode font floor #21109, browser notification
// diagnostics #21068, model defaults #21127) onto the e5bff6465cfe row plus
// this PR measures 2,172,974 injected JS bytes on Node 26.12.1 (component CSS
// 2,013,044), +732 over the 2,172,242 row above. Re-track with the same
// 713 / 1,713 margins.
// Merging main 665c1bee1bab (through #21109) with this PR's turn-bookmark
// transcript stubs and catalog entries measures 2,170,952 injected JS bytes on
// Node 24.22.1 (component CSS 2,012,738), +212 over the 2,170,740 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main f59c6a6e2b55 (conversation turn bookmarks #21025 plus #21210,
// #21150, #21167) onto the c210e107072f row plus this PR measures 2,173,185
// injected JS bytes on Node 26.12.1 (component CSS 2,014,335), +211 over the
// 2,172,974 row above. Re-track with the same 713 / 1,713 margins.
// Merging main dfb170b0ef81 (Session Overview narrow mobile S1–S9 and queue
// navigation #21118) onto the f59c6a6e2b55 row plus this PR keeps 2,173,185
// injected JS bytes on Node 26.12.1 (component CSS 2,014,541), +0 over the
// 2,173,185 row above. Re-track with the same 713 / 1,713 margins.
// Merging main c3709123f441 (core Qwen auto-compaction recovery #21131 and
// ACP SDK 0.22.1 alignment #21147) onto the dfb170b0ef81 row plus this PR
// measures 2,173,185 injected JS bytes on Node 26.12.1 (component CSS
// 2,014,541), +0 over the 2,173,185 row above. Re-track with the same
// 713 / 1,713 margins.
// Merging main through c644835e68ca (through #21221 and the Event Inbox
// Copilot #21175) onto the c3709123f441 row plus this PR measures 2,173,158
// injected JS bytes on Node 26.12.1 (component CSS 2,015,615), -27 under the
// 2,173,185 row above. Re-track with the same 713 / 1,713 margins.
// Merging main 00b38be88083 (after 02a0eb29a159) plus this PR's six
// queue.shell*/shellHistory.* keys in the EN/ZH-CN i18n catalogs inlined into
// the transcript entry measures 2,171,556 injected JS bytes on Node 22.23.4
// x64 (component CSS 2,014,921), +604 over the 2,170,952 row above (measured
// on Node 24.22.1). This PR's interactive shell-queue and quick-history
// components remain outside the document entry; third-party inputs are
// unchanged and FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same
// 713 / 1,713 margins.
// Merging main 02a0eb29a159 (81 commits through #21191 compaction-settings
// shortcut removal, #21147 ACP SDK 0.22.1, #21118 mobile Session Overview,
// #21057 Inbox Agent, #21025 turn bookmarks, #20396 MCP env expansion, #20989
// retry controls, and the v0.30.6 release) on top of this PR's compression
// feedback/cancel work measures 2,171,015 injected JS bytes on Node 22.23.4
// x64 (component CSS 2,013,224), +63 over main's 2,170,952 pin; the
// FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger rows are kept, so
// re-track with the same 713 / 1,713 margins.
// Merging main 1936bfe1be36 (#20963 ACP quarantine/shard/multi-workspace
// diagnostics, the dev/managed-agent merge #20691 with managed deliverables
// catalogs, and #21100 empty-session GET coalescing) on top of this PR's
// compression feedback/cancel work measures 2,171,047 injected JS bytes on
// Node 22.23.4 x64 (component CSS 2,013,707), +32 over the 2,171,015 row;
// the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger rows are
// kept, so re-track with the same 713 / 1,713 margins.
// Merging main 6ad7a9fe7532 (through #20963) with this PR's compact
// background-task completion row (a ChevronRightIcon import, expand/collapse
// state, and three transcript-inlined catalog keys across EN, ZH-CN and AR)
// measures 2,172,843 injected JS bytes on Node 26.12.1 (component CSS
// 2,016,376, separate). Re-track with the same 713 / 1,713 margins.
// Merging main c666e4de80f2 (SystemMessage compact task completion row #21192,
// managed-agent key ordering #21259, CodeQL split #21251) onto the
// c644835e68ca row plus this PR measures 2,175,017 injected JS bytes on Node
// 26.12.1 (component CSS 2,018,139), +1,859 over the 2,173,158 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main 413b106e907d onto this PR measures 2,173,321 injected JS bytes
// on a Node 26.12.1 full workspace build (component CSS 2,017,260), +478 over
// the 2,172,843 row. Re-track with the same 713 / 1,713 margins.
// Merging main c245228e00a7 (through #21306, including #21099 folded initial
// displayName, #20280 PR comment excerpts, #20981 PR watch triage, #21280
// navigation-rail smoke split) onto the c666e4de80f2 row plus this PR
// measures 2,175,422 injected JS bytes on Node 26.12.1 (component CSS
// 2,017,959), +405 over the 2,175,017 row above. Re-track with the same
// 713 / 1,713 margins.
// Merging main through b2089cd74b1d (including 70193acd5036: Watch and Fix
// round strip, model route health, multi-workspace loading, desktop model
// effort, and the model-health ChatPane hook) onto the c245228e00a7 row plus
// this PR measures 2,175,293 injected JS bytes on Node 26.12.1 (component CSS
// 2,018,675), -129 under the 2,175,422 row above. Re-track with the same
// Merging main 06e53fd61cc4 (with #21192's compact background-task completion
// row) plus this PR's six queue.shell*/shellHistory.* keys in the EN/ZH-CN
// catalogs inlined into the transcript entry measures 2,173,415 injected JS
// bytes on Node 22.23.4 x64 (component CSS 2,018,036), +572 over the 2,172,843
// row above (measured on Node 26.12.1). This PR's interactive shell-queue and
// quick-history components remain outside the document entry; third-party
// inputs are unchanged and FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the
// same 713 / 1,713 margins.
// Merging main 413b106e907d onto this PR measures 2,173,321 injected JS bytes
// on a Node 26.12.1 full workspace build (component CSS 2,017,260), +478 over
// the 2,172,843 row. Re-track with the same 713 / 1,713 margins.
// Merging main c245228e00a7 plus this PR's six queue.shell*/shellHistory.*
// keys in the EN/ZH-CN catalogs inlined into the transcript entry measures
// 2,173,820 injected JS bytes on Node 22.23.4 x64 (component CSS 2,017,923),
// +499 over the 2,173,321 row above (measured on Node 26.12.1). This PR's
// interactive shell-queue and quick-history components remain outside the
// document entry; third-party inputs are unchanged and FORBIDDEN_DOCUMENT_INPUTS
// passes. Re-track with the same 713 / 1,713 margins.
// Merging main cf0ba58259e9 (through #21207 and #21238) plus this PR's six
// queue.shell*/shellHistory.* keys in the EN/ZH-CN catalogs inlined into the
// transcript entry measures 2,175,178 injected JS bytes on Node 22.23.4 x64
// (component CSS 2,018,295), +1,358 over the 2,173,820 row above. This PR's
// interactive components remain outside the document entry; third-party inputs
// are unchanged and FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same
// 713 / 1,713 margins.
// Merging main 268a15438750 (18 commits: #21183 mobile turn headers, #21192
// compact background-task row, #21175 Event Inbox Copilot, #21198 model row
// reveal, #21205 inline follow-ups, #21251 CodeQL split, managed-agent
// locking/polling work, and ACP lifecycle methods #21222-#21224) on top of
// this PR's compression feedback/cancel work measures 2,172,868 injected JS
// bytes on Node 22.23.4 x64 (component CSS 2,016,937), +25 over main's
// 2,172,843 pin; the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides'
// ledger rows are kept, so re-track with the same 713 / 1,713 margins.
// Merging main 25910ffa9fba (25 commits: #21266 compact turn token metrics,
// #21103 overlay stack and Escape registry, #20719 trajectory timing columns,
// #21187 autofix-pr orchestration, #21047 Session Overview stack/grouping,
// #21177 panel registry, #21145 managed-local guard, #21029 SettingsMessage
// split, #21197 rail More menu, #21193 Live discovery URL, #21284 ACP retry
// locks, and other fixes) with this PR's compression feedback/cancel work
// measures 2,172,736 injected JS bytes on Node 22.23.4 x64 (component CSS
// 2,017,158), 132 below the 2,172,868 row; the FORBIDDEN_DOCUMENT_INPUTS
// guard passes. Both sides' ledger rows are kept, so re-track with the same
// 713 / 1,713 margins.
// Merging main 8aa5ee62ecc8 (15 commits since 25910ffa9fba: #21208 sub-session
// fleet task chips, #20997 daemon long-run baseline, #21156 FileHistory stat
// fast path, #21099 first-prompt displayName, #20280 PR comment excerpts,
// #21280 CodeQL/navigation-rail split, and other fixes) with this PR's
// compression feedback/cancel work measures the same 2,172,736 injected JS
// bytes on Node 22.23.4 x64 (component CSS 2,016,642); those changes stay
// outside the transcript entry and this PR's transcript stubs keep the bundle
// below main's own pin. The FORBIDDEN_DOCUMENT_INPUTS guard passes; pin
// unchanged, re-tracked with the same 713 / 1,713 margins.
// Merging main a13497a89386 (2 commits since 8aa5ee62ecc8: #21229 core
// repetitive-call compaction recovery, #20280 PR comment excerpts) with this
// PR's compression feedback/cancel work measures 2,173,252 injected JS bytes
// on Node 22.23.4 x64 (component CSS 2,016,642), +516 over the 2,172,736 row;
// the FORBIDDEN_DOCUMENT_INPUTS guard passes. Both sides' ledger rows are
// kept, so re-track with the same 713 / 1,713 margins.
// Merging main 07a2f208ceed (through #21143) with this PR's localized
// PR-watch health labels and shared phase mapping measures 2,173,965 injected
// JS bytes on Node 26.12.1 (component CSS 2,017,260, separate), +1,122 over
// the 2,172,843 row above. Re-track with the same 713 / 1,713 margins.
// Merging main 25910ffa9fba (through #21266 and #21187) and main 4a7731d6457a
// (#20981) with this PR's localized PR-watch health labels and unified
// autofix-pr round flow measures 2,173,833 injected JS bytes on Node 26.12.1
// (component CSS 2,017,783, separate). Re-track with the same 713 / 1,713
// margins.
// Merging main c245228e00a7 (through #21305) with this PR's localized
// PR-watch health labels and unified autofix-pr round flow measures 2,174,349
// injected JS bytes on Node 26.12.1 (component CSS 2,016,787, separate).
// Re-track with the same 713 / 1,713 margins.
// Merging main 5c7c700e9e30 (through #21299) measures 2,175,971 injected JS
// bytes on Node 22.23.4 (component CSS 2,017,159, separate); this PR's shell
// composer copy is interactive-only and absent from the transcript metafile.
// Re-track with the same 713 / 1,713 margins.
// Merging main bc54c81867f8 (through #21359, including #20950 model route
// health, #20983 workspace-scoped settings models, #19900 daemon startup
// scaling, and title-suggestion/trajectory improvements) onto the
// b2089cd74b1d row plus this PR measures 2,177,940 injected JS bytes on Node
// 26.12.1 (component CSS 2,018,331), +2,647 over the 2,175,293 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main 5e03aefe1085 (through #21333, including #20553 composer
// compression progress and #21319 artifact snapshot supersede) onto the
// bc54c81867f8 row plus this PR measures 2,178,000 injected JS bytes on Node
// 26.12.1 (component CSS 2,018,331), +60 over the 2,177,940 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main bc54c81867f8 (through #21359) plus this PR's six
// queue.shell*/shellHistory.* keys in the EN/ZH-CN catalogs inlined into the
// transcript entry measures 2,176,338 injected JS bytes on Node 22.23.4 x64
// (component CSS 2,018,295), +2,118 over the 2,174,220 row above (measured on
// Node 26.12.1). This PR's interactive shell-queue and quick-history
// components remain outside the document entry; third-party inputs are
// unchanged and FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the same
// 713 / 1,713 margins.
// Merging main 5e03aefe1085 (through #21333) plus this PR's six
// queue.shell*/shellHistory.* keys in the EN/ZH-CN catalogs inlined into the
// transcript entry measures 2,176,398 injected JS bytes on Node 22.23.4 x64
// (component CSS 2,018,295), +60 over the 2,176,338 row above. Third-party
// inputs are unchanged and FORBIDDEN_DOCUMENT_INPUTS passes. Re-track with the
// same 713 / 1,713 margins.
// Merging main 5e03aefe1085 (through #20553 composer compression strip and
// #21320) with this PR's compression feedback/cancel work — unifying the S1
// feedback layer with the S2 cancelCompress engine and keeping both the
// context-compression-ux and composer-compression-strip transcript catalogs —
// measures 2,175,830 injected JS bytes on Node 22.23.4 x64 (component CSS
// 2,017,014). The FORBIDDEN_DOCUMENT_INPUTS guard passes; re-track with the
// same 713 / 1,713 margins.
// Keep the higher main 5e4f5f11656 measurement of 2,175,911 JS bytes on
// Node 22.24.0. The nightly version added 26 bytes, taking #21393 four
// bytes over the former 2,175,933 ceiling.
// Merging main 225788e7a341 (through #21392, #21227 turn critical-path
// timing, #21215 serve perf, #21281 git guard, #20570 manual compression
// feedback, #21384, #21244, #21375, #21354, #21293, #21310 mock-route RPC
// storm, #21302 legacy ACP loop removal, #21318 ACP history replay move,
// #21285 chat-trajectory navigation, #21218 generated-ui lazy spawn, #21179
// voice WS parallel open, #21356, #21024, #21357, #21180, #21184 session
// supervisor, #21153 PR watch transitions, #21196, #21158, #21234, #21398,
// #21399) onto the 5e03aefe1085 row plus this PR and its review follow-ups
// measures 2,178,207 injected JS bytes on Node 26.12.1 (component CSS
// 2,018,186), +207 over the 2,178,000 row above. Re-track with the same
// 713 / 1,713 margins.
// Merging main b4871a4bbd98 (1c9c54 autofix-pr merge-commit detection,
// desktop live-preview origins, CI failure signature; b4871a serve export
// move #21402 and nightly export-budget refresh #21394) onto the
// 225788e7a341 row plus this PR keeps 2,178,207 injected JS bytes on Node
// 26.12.1 (component CSS 2,018,186), +0 over the 2,178,207 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main 6e4e553421d5 (core generated-ui static registration prune
// #21382, managed-local daemon status and health sync #21282, apt mirror
// probe #21401) onto the b4871a4bbd98 row plus this PR keeps 2,178,207
// injected JS bytes on Node 26.12.1 (component CSS 2,018,186), +0 over the
// 2,178,207 row above. Re-track with the same 713 / 1,713 margins.
// Merging main 243f26e6195b (sidebar status palette, icons, micro-badges,
// and mobile density #21380) onto the 6e4e553421d5 row plus this PR measures
// 2,178,205 injected JS bytes on Node 26.12.1 (component CSS 2,018,709),
// -2 under the 2,178,207 row above. Re-track with the same 713 / 1,713
// margins.
// Merging main babde7e5d8fb (Session Supervisor AI triage view #21185, MCP
// tools/list_changed refresh #21407, hosted-harness tool-rebuild perf,
// managed-agent JDBC trims #21278, autofix watches matcher #21345, and
// web-shell test stabilizations) onto the 243f26e6195b row plus this PR keeps
// 2,178,205 injected JS bytes on Node 26.12.1 (component CSS 2,019,033), +0
// over the 2,178,205 row above. Re-track with the same 713 / 1,713 margins.
// Merging main abd3cf4b3e6a (#20789 PR unbind, #21076 multi-workspace
// worktree management, #21387 managed channel adapter migration, #21388/
// #21389 stalled and repetitive-tool recovery, #21181 voice perf, #21412,
// #21419) onto the babde7e5d8fb row plus this PR measures 2,178,341
// injected JS bytes on Node 26.12.1 (component CSS 2,019,375), +136 over the
// 2,178,205 row above. Re-track with the same 713 / 1,713 margins.
// Merging main fbaeb287a8c4 (PR #21405 PR-watch observation diagnostics,
// #21370 daemon webview proxy, #21417 conversation search, #21415 ETag
// caching, #21364 polling/SSE batching, #21414 detached retention, #21413
// worktree restore, #21485 export budget prerelease allowance, #21448 CI
// test stabilization, #21460/#21438/#21437/#21435/#21376 perf and fixes)
// onto the abd3cf4b3e6a row plus this PR keeps 2,178,341 injected JS bytes on
// Node 26.12.1 (component CSS 2,019,375), +0 over the 2,178,341 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main f783b14e4822 (62 commits through #20789 PR unbinding, #21185
// Session Supervisor, #21380 sidebar status polish, #21420 tool replay detail
// toggles, and #21310 mock-route E2E timing) plus this PR's six
// queue.shell*/shellHistory.* keys in the EN/ZH-CN catalogs inlined into the
// transcript entry measures 2,176,739 injected JS bytes on Node 22.23.4 x64
// (component CSS 2,019,339), +341 over the 2,176,398 row above. This PR's
// interactive shell-queue and quick-history components remain outside the
// document entry; third-party inputs are unchanged and FORBIDDEN_DOCUMENT_INPUTS
// passes. Re-track with the same 713 / 1,713 margins.
// Merging main f2f7374f503a, which carries the rows above, with this PR's
// remote-connection diagnostics i18n keys (EN in i18n.tsx, ZH-CN in
// i18n-zh-cn.ts, both inlined into the transcript export) measures 2,174,965
// injected JS bytes on Node 26.12.1 (component CSS 2,016,787; forbidden-input
// guard passes). Re-track with the same 713 / 1,713 margins.
// Merging main 70193acd5036 (through #21322's live-discovery fixture fix and
// the wave-4 core-barrel migration) measures 2,174,836 injected JS bytes on
// Node 26.12.1 (component CSS 2,016,849), -129 under the 2,174,965 row because
// main shrank both arms. Re-track with the same 713 / 1,713 margins.
// Merging main 67a30d848534 (20 commits, zero overlap with this PR's 25 files)
// measures 2,174,801 injected JS bytes on Node 26.12.1 (component CSS
// 2,017,159), -35 under the 2,174,836 row. Re-track with the same 713 / 1,713
// margins.
// Merging main 37cfe766aaae (through #20957's PR-watch health labels) measures
// 2,177,483 injected JS bytes on Node 26.12.1 (component CSS 2,017,159). The
// +2,682 growth over the 2,174,801 row is main's (main's own recorded 2,174,220
// was stale and main itself exceeds its ceiling). The renderer does inline the
// translation table: reverse-applying this PR's i18n net diff on the merged
// head measured 2,175,707, so this PR's keys contribute 1,776 bytes (an earlier
// note claiming 0 bytes came from a scratch control whose symlinked node_modules
// resolved workspace packages into this tree). Re-track with the same 713 /
// 1,713 margins.
// Merging main 2756126b48e2 (32 commits) with this PR measures 2,177,687
// injected JS bytes on Node 26.12.1 (component CSS 2,017,159); reverse-applying
// this PR's i18n net diff on this merged head measures 2,175,911, again a
// 1,776-byte contribution from this PR's keys. Re-track with the same 713 /
// 1,713 margins.
// Merging main 225788e7a341 (12 commits, including #20570's compression
// feedback/cancel work) with this PR measures 2,177,750 injected JS bytes on
// Node 26.12.1 (component CSS 2,017,014); reverse-applying this PR's i18n net
// diff on this merged head measures 2,175,974, again a 1,776-byte contribution
// from this PR's keys. Re-track with the same 713 / 1,713 margins.
// Merging main 243f26e6195b (9 commits, including #21380's sidebar palette
// polish and #21394's nightly budget refresh) with this PR measures 2,177,748
// injected JS bytes on Node 26.12.1 (component CSS 2,017,537); reverse-applying
// this PR's i18n net diff on this merged head measures 2,175,972, again a
// 1,776-byte contribution from this PR's keys. Re-track with the same 713 /
// 1,713 margins.
// Merging main b953622852f2 (24 commits, including #21185's Session Supervisor
// AI triage view and #21420's Managed detail toggle spec fix) with this PR
// measures 2,177,884 injected JS bytes on Node 26.12.1 (component CSS
// 2,018,203); reverse-applying this PR's i18n net diff on this merged head
// measures 2,176,108, again a 1,776-byte contribution from this PR's keys.
// Re-track with the same 713 / 1,713 margins.
// Merging main ae885622fe4a (341 files: #21368 serve executionSandbox, #21516
// hosted input store perf, #21515 web-shell public declarations, #21465
// internal Live workspace polling, #21509 procedural agent loop removal,
// #21493 serve review library move, #21486 Project Dream capacity, #21466
// archive refusal work state, #21189 remote-connection diagnostics, #21427
// stale workspace previews, etc.) onto the fbaeb287a8c4 row plus this PR
// measures 2,180,117 injected JS bytes on Node 26.12.1 (component CSS
// 2,019,375), +1,776 over the 2,178,341 row above. Re-track with the same
// 713 / 1,713 margins.
// Merging main bef8ee562efc (v0.30.8 release, #21385 lazy Managed tool
// details, #21447 control-plane workload/JVM/DB pool ops in Daemon Status,
// #21428 PR repair model pool, #21449 managed Feishu adapter, #21362 history
// report dedupe, #21472 voice DNS pinning, #21483/#21495 fixes) onto the
// ae885622fe4a row plus this PR measures 2,180,125 injected JS bytes on Node
// 26.12.1 (component CSS 2,019,375), +8 over the 2,180,117 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main a7d7e77e7f3d (206 files: #21232 bounded user dream batches
// and safe archive, #21430 autofix pre-compression guard and PR automation
// settings card, #21416 transcript index cache, #21517 DingTalk OAuth,
// #21243 Managed usage/tool timing, #21433 PR decision console and
// sandboxed verification verdicts, sdk v0.1.58 release) onto the
// bef8ee562efc row plus this PR measures 2,180,494 injected JS bytes on
// Node 26.12.1 (component CSS 2,019,701), +369 over the 2,180,125 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main eb07c978600f (Inbox Copilot multi-batch planning, same-session
// PR merging and collapsible UI #21343; PR-decision test deflake #21500) onto
// the a7d7e77e7f3d row plus this PR keeps 2,180,494 injected JS bytes on
// Node 26.12.1 (component CSS 2,019,701), +0 over the 2,180,494 row above.
// Re-track with the same 713 / 1,713 margins.
// Merging main ae885622fe4a (through #21368 executionSandbox serve support and
// the latest web-shell/transcript bundles) plus this PR's shell-queue/quick-
// history slice and R5 fixes (queued-edit clear, cmd paired-% refusal,
// shell-mode async file-reference discard, proportional quick-strip leading)
// measures 2,178,515 injected JS bytes on Node 22.23.4 x64 (component CSS
// 2,019,339 unchanged), +631 over the 2,177,884 row above. This PR's
// interactive shell-queue and quick-history components remain outside the
// document entry; third-party inputs are unchanged and FORBIDDEN_DOCUMENT_INPUTS
// passes. Re-track with the same 713 / 1,713 margins.
// Merging main d7e1b342430c (61 commits, 746 files: #21321 Model settings
// multi-workspace overhaul, #21591 compact PR-suggestion composer bar, #21571
// remote-connection diagnostics follow-ups, #21487 shared chats-dir index
// cache, #21474 explicit artifact registration, #21434 managed turn/tool
// phase timing, #21463 MCP 2026-07-28 negotiation, #21494/#21561 Bun AOT
// preview, #21624 rewind preserves later edits, #21620/#21614/#21625/#21613/
// #21612 fixes, CI/verify follow-ups) onto the eb07c978600f row plus this PR
// measures 2,181,182 injected JS bytes on Node 26.12.1 (component CSS
// 2,021,944), +688 over the 2,180,494 row above. Re-track with the same
// 713 / 1,713 margins.
// Merging main b54f1def0d9b (including #21734 desktop turn headers and #21239
// live shell group hints; main alone measures 2,181,167 injected JS bytes,
// component CSS 2,024,776) with PR #21756's virtual-scroll transition and
// offscreen row/table measurement hooks measures 2,183,547 injected JS bytes
// on Node 22.23.4 (+2,380 over main; third-party inputs unchanged). Re-track
// with the same 713 / 1,713 margins.
// Compact MCP summaries and EN/ZH-CN copy (#21771) merged with 3e38189d6985
// measure 2,193,796 injected JS bytes on Node 22.23.5 (2,027,662 separate
// CSS bytes). Keep the existing 713 / 1,713 margins.
// Merging main f6af194a4619 (#21619 aux model control plane, #22007 turn
// header tooltip, plus earlier #21783/#21939/#21860) onto the 3e38189d6985 row
// measures 2,197,587 injected JS bytes on Node 26.12.1 (component CSS
// 2,031,580). Re-track with the same 713 / 1,713 margins.
// Chat noise modes (MessageList noise projection with transcript-stubbed filter
// hooks) merged with main d8bf86d8b36e measure 2,182,267 injected JS bytes on
// Node 26.12.1 (component CSS 2,039,021). Re-track with the same 713 / 1,713
// margins.
// Mid-turn chart collapse exemption (#22330) merged with main 920db07830b6
// measures 2,184,185 injected JS bytes on Node 24.24.0 (component CSS
// 2,045,300); main alone measures 2,183,888, so the exemption adds 297. Its
// fence scanner is guarded out of the transcript entry: the exported document
// renders with renderMode="document", where charts are disabled and neither
// collapse nor chat-noise filtering runs, so the scanner could never fire.
// Reply selection quote chips decode leading quote blocks in the read-only
// transcript and render compact static chips; interactive composer copy stays
// transcript-stubbed (empty locale stub) and third-party input bytes are
// unchanged. After merging main b77f828df193 with the quote review fixes
// (split-segment locate, full-length suffix scoring, disabled composer restore,
// managed preview stripping, queued attachment preservation, dictation quote
// revisions, command/history/persistence guards), the merged tree measures
// 2,194,551 injected JS bytes (component CSS 2,057,311), about +12 KB over the
// 2,182,267 shared-tree baseline. Re-track with the same 713 / 1,713 margins.
// Merging main 707feeac835a9 (Harness transcript read-only support, reply
// selection quote chips, explicit local workspace registration, sidebar
// failing-checks label alignment and related tests) with PR #20282's on-demand
// PR discussion sheet measures 2,159,406 injected JS bytes on Node 26.12.1
// (component CSS 2,062,472). The sheet UI and locale copy stay
// transcript-stubbed, the forbidden-input guard passes, and the third-party
// input mix is unchanged. Re-track with the same 713 / 1,713 margins.
// Main 3313ec75965f (PR #20282 merged onto db25682a5d91, which included
// #22183, #22551, #22599, and #20735 after 707feeac835a9) and 5958e40fc200
// (#21946) measure 2,161,824 injected JS bytes on both Linux CI (Node 22.23.4)
// and macOS (Node 24.12.0), with component CSS unchanged at 2,062,472,
// third-party inputs unchanged, and the forbidden-input guard passing.
// Re-track with the same 713 / 1,713 margins.
// Main 51496322574c measures 2,163,524 injected JS bytes on macOS (Node
// 24.12.0, component CSS 2,068,155), leaving 13 bytes below the previous
// 2,163,537 ceiling. Moving StatsMessage's unavailable notice off
// transcript-stubbed tokenUsage.unavailable onto stats.unavailable adds 209
// injected JS bytes across the transcript-inlined EN/ZH-CN/AR catalogs,
// measuring 2,163,733 bytes with component CSS unchanged at 2,068,155,
// third-party inputs unchanged, and the forbidden-input guard passing.
// PR #22582's transcript-side parsing (AST-backed trailing Answer JSON
// stripping, shell command gate, and secondary transcript readers) adds
// 16,785 bytes, measuring 2,180,518 injected JS bytes on Node 22.23.4 and
// Node 26.12.1 (component CSS 2,068,155), with the forbidden-input guard
// passing and third-party inputs unchanged. Re-track with the same 713 /
// 1,713 margins.
// Chat timeline dividers (#22893: compaction, model switch, and Thinking Effort
// dividers in SystemMessage, transcriptToMessages, timeline-dividers, and the
// transcript-inlined EN/ZH-CN/AR catalogs) measure 2,187,504 injected JS bytes
// on Node 24 (component CSS 2,072,239), with the forbidden-input guard passing
// and third-party inputs unchanged. Re-track with the same 713 / 1,713 margins.
// Daemon log viewer copy reaches the eager EN/ZH-CN/AR catalogs; the transcript
// build swaps the message module for an empty stub, so only the catalog
// import/spread lands here. On this workspace (Linux, Node 26.12.1) merged main
// 3dd31cedeeb6b with the daemon log viewer measures 2,188,628 injected JS bytes
// with component CSS at 2,073,163, the third-party input mix unchanged from
// merged main, and the forbidden-input guard passing. Re-track with the same
// 713 / 1,713 margins.
// Merging main 814e08adfc5 (with the daemon log viewer baseline above; main
// alone measures 2,188,628 JS bytes / 2,074,127 CSS bytes on this host's macOS
// arm64 Node 24.18.1) with D25's 49 managed.git* keys measures 2,194,330 JS
// bytes (+5,702) and 2,074,127 component CSS bytes (+0), third-party top
// inputs unchanged and the forbidden-input guard passing. Re-track with the
// same 713 / 1,713 margins.
// Keeping the main prompt answer visible when later background updates land
// (#23155) adds transcript-reachable background-marker ownership helpers in
// background-turn.ts wired into MessageList.tsx's applyTurnCollapse. CI's
// Build lane (Linux, Node 22.23.4) measures 2,196,334 injected JS bytes on
// head 884870e69a5 against 2,195,535 on merged main 089d431c11e (+799),
// component CSS unchanged at 2,075,631, forbidden-input guard passing, and
// third-party top inputs unchanged. Re-track with the same 713 / 1,713
// margins.
// Web Shell side-task quote actions (#23201) add the localized sideTask.quote*
// copy to the transcript-inlined EN/ZH-CN catalogs; the interactive button and
// status UI are replaced by SideTaskQuoteButton.transcript-stub.tsx in the
// document entry. CI's Build lane measured 2,199,525 injected JS bytes before
// that stub; post-stub local build measures 2,198,360 on Linux Node 26.12.1,
// with component CSS at 2,075,142, the forbidden-input guard passing, and the
// third-party input mix unchanged. Re-track to the post-stub measurement with
// the same 713 / 1,713 margins.
// PR #23156/#23157 (session artifact list plus workspace artifact library
// filters) adds transcript-reachable file-type extension lists in
// FileTypeIcon, empty artifact-list message stubs spread into the eager
// EN/ZH-CN/AR catalogs, and the shared local-command classifier. On this
// workspace (Linux, Node 22.23.4) the merged tree with main 28f7ef82d0af
// measures 2,198,190 injected JS bytes against 2,198,020 on that main alone
// (+170), component CSS at 2,076,447 bytes, forbidden-input guard passing,
// and third-party top inputs unchanged. Re-track with the same 713 / 1,713
// margins.
// Personal Worker workspace menu `sidebar.workspaceDiff` catalog entry lands
// in the eager EN/ZH-CN catalogs inlined wholesale into the transcript bundle;
// no transcript component code or third-party input is added and the
// forbidden-input guard passes. CI's Build unit-test tree lane (Linux, Node
// 22.23.4, job 163834054897 on run 52918790578) measures 2,198,084 injected JS
// bytes on the merged tree (component CSS 2,079,859, local Node 26 build
// 2,198,020), crossing the previous 2,198,047 ceiling by 37 bytes. Re-track
// with the same 713 / 1,713 margins.
// Combined with main 15cd30395df26 (local main build 2,198,020 JS bytes) our
// post-stub side-task quote copy plus workspaceDiff copy measure 2,198,421
// injected JS bytes on Linux Node 26.12.1 (component CSS 2,081,352), with the
// forbidden-input guard passing and third-party inputs unchanged. Re-track
// with the same 713 / 1,713 margins.
// Unifying timed-wait presentation across completed summaries, TurnExecution,
// ShellHistory and expanded ShellToolOutput cards brings `getWaitReason`,
// shared sleep parsing/duration helpers, the `waited` summary stat, and four
// localized i18n keys across the transcript-inlined EN/ZH-CN/AR catalogs so
// exported documents render completed timed waits consistently without empty
// shell output chrome. On Linux (Node 26.12.1) against origin/main
// 753aac7146079 (2,197,887 JS / 2,080,993 CSS), this merged tree measures
// 2,202,989 injected JS bytes (+5,102) and 2,082,746 component CSS bytes
// (+1,753), with third-party top inputs unchanged and the forbidden-input
// guard passing. Re-track with the same 713 / 1,713 margins.
// Combined with main 3850a00747a7 and our post-stub side-task quote copy, the
// merged tree measures 2,203,967 injected JS bytes and 2,083,105 component CSS
// bytes on Linux Node 26.12.1, with the forbidden-input guard passing and
// third-party inputs unchanged. Re-track with the same 713 / 1,713 margins.
// Merging #23156 with main 4945a222710 on macOS (Node 22.22.2) measures
// 2,203,617 injected JS bytes against 2,203,435 on main alone (+182), with
// 2,082,381 component CSS bytes. The forbidden-input guard passes and the
// top third-party inputs are unchanged. Keep the 713 / 1,713 byte margins.
// Combined with main 04790c4263c2 and our post-stub side-task quote copy, the
// merged tree measures 2,204,749 injected JS bytes and 2,083,316 component CSS
// bytes on Linux Node 26.12.1, with the forbidden-input guard passing and
// third-party inputs unchanged. Re-track with the same 713 / 1,713 margins.
const MEASURED_DOCUMENT_RUNTIME_BYTES = 2_204_749;
const DOCUMENT_RUNTIME_WARNING_BYTES = MEASURED_DOCUMENT_RUNTIME_BYTES + 713;
// Grouped deletion plus main 159f8d0266 measures 2,041,583 JS bytes
// (CSS is separate). Per-cause loop-stop text (#14828: seven keys across two
// locales plus their mapping) adds 5,139: 2,041,583 against 2,046,722 on main
// 158ff26aeb without and with the change, leaving 3,278 below this ceiling.
// Main 8345f5ceec then measured 2,049,419. Passing Web Shell theme tokens to
// MCP Apps as standard style variables adds 820: 2,049,419 against 2,050,239
// on that main without and with the change, leaving 2,761 below this ceiling.
// Recovery UI and availability consumers (#14980) add 1,787, measured
// against merged main 65051590d9, so the merged build stays below this
// ceiling.
//
// The markdown-chart 0.1.12 -> 0.4.1 upgrade (#16021) measures 2,053,466 on
// head de6c47d879 against 2,034,760 on its merge parent: +12,947 in
// @datafe-open/markdown-chart, +4,251 in markdown-chart-echarts, +1,219 in the
// transcript entry's new echartsChart.* labels, and +289 across the adapter
// and its transitive inputs. The AG Grid graph the adapter now imports is
// dead in document mode and stubbed out below, so it contributes no bytes
// here. That head was last built before the 2026-11-09 Web Shell changes, so
// the merged tree measures 2,065,087, 11,621 above the head figure. The
// warning sits 913 above the merged measurement and the ceiling 4,913 above
// it.
//
// The patched Zod 4 upgrade (#16434) adds 43,494 bytes when rebuilt against
// the same candidate with Zod 3. Merged main 754792b8d1 measures 2,129,325
// bytes and the forbidden-input guard still passes, leaving 2,675 bytes below
// the previous 2,132,000-byte ceiling.
// Main 0eb27d3b measures 2,132,531 bytes on Node 22.23.2 and 24.19.0,
// with the forbidden-input guard passing, leaving 3,469 bytes below this cap.
// The local-files usability copy (#17198: change-directory/reconnect notices,
// the insecure-context tunnel instruction with its local-port branch, and the
// deferred-change notice, across two locales) measures 2,136,115 bytes on
// head 6286c8cb11 in CI, 115 above the previous 2,136,000 ceiling. The warning
// sits 885 above that measurement and the ceiling 1,885 above it.
// The composer task-explain side question (#17398: the explain display line,
// the "?" aria label and tooltip, and the panel copy, across two locales, plus
// the transcript-reachable explain wiring) adds 904 bytes: main d41eda5123
// measures 2,137,893 (107 below the previous 2,138,000 ceiling) and head
// d5f6a103a6 measures 2,138,797 in CI, 797 above it. The warning sits 203 above
// that measurement and the ceiling 1,203 above it.
// The document runtime measured 2,138,044 bytes on head 2ef7af8e69, 44 above
// the previous 2,138,000 ceiling. SessionGoalMarker is NOT reachable from the
// document entry (it is imported only by WebShellSidebar) and the RU catalog
// is stubbed in transcript mode, so the sidebar goal marker feature (#17515)
// contributes only its EN/ZH `sidebar.sessionGoal` label strings (~151 bytes)
// to this bundle. This PR's deliberate budget raise was folded into main's
// larger `/send` ceilings below when merging, so the CURRENT caps apply: the
// warning sits 7,056 above that measurement and the ceiling 8,056 above it.
// Those two figures price THIS feature against the caps, not the remaining
// headroom: after merging main the same tree measures 2,145,649 locally,
// already over the warning and 451 below the ceiling. Size new copy against
// that 451, and re-measure in CI before trusting it.
// The `/send` command, its composer chip and session tab copy (ten keys
// across two locales) add 1,283: 2,137,893 against 2,139,176 locally on main
// 039ed577fb without and with the change. Recording the exchange in the
// caller (the "To" and "From" lines on a user message, the waiting chip, and
// the parsing of where a message went; four keys added and one removed,
// across two locales) adds 1,497 more. Merged with the explain side question
// above, the branch measured 2,141,606 locally on main 5fc5a98ecc; marking a
// turn another session's reply starts (its card label, keeping the card in a
// folded turn, and opening that session from it) brings it to 2,142,326. The
// warning sits 774 above that measurement and the ceiling 1,774 above it.
// Generic Webhook copy (#17405: ten keys across two locales) adds 2,154:
// the same tree with main 7a9b270d's dictionary measures 2,142,233 bytes,
// against 2,144,387 with the new copy. CSS and third-party inputs are unchanged,
// and the forbidden-input guard passes. Leave 713 bytes to the warning and
// 1,713 to the ceiling.
// The Goal sidebar marker (#17515) and the background-task composer chips
// (#17398) then grew the transcript dictionary past that ceiling: the Lint &
// Static / Build lane on main d83fa2154e measures 2,146,529 JS bytes (CSS
// 2,423,645, separate), 429 over the old 2,146,100 cap, which reddened every
// PR's build. The bundle pulls web-shell's whole i18n table, so these legitimate
// first-party strings land here; the third-party input mix is unchanged and the
// forbidden-input guard passes. Re-track the lane measurement: leave 671 bytes
// to the warning and 1,671 to the ceiling. (A local build against the worktree's
// own node_modules measures lower — 2,138,797 — but the lane's absolute number
// is what these constants track.)
// Arabic transcript strings and RTL runtime wiring are retained in the
// document bundle; interactive-only Arabic and Traditional Chinese are stubbed.
// With the same installed dependencies on Node 24.22.3, main d83fa2154e
// measures 2,146,529 JS bytes and Arabic head 15d3a19824 measures 2,191,830.
// Their merge plus the RTL fixes measures 2,195,499 (+48,970 over main,
// +3,669 over the Arabic head). Third-party input bytes are unchanged and
// the forbidden-input guard passes for all three. The warning sits 501
// bytes above the merged measurement and the ceiling 1,501 above it.
// The workspace artifact library copy (nine keys across three locales) is
// interactive-only: managed-artifact-library-messages.transcript-stub.ts
// replaces it in transcript mode, so it contributes no bytes here. Merging
// main c5247e9727 (its transcript-reachable copy since d83fa2154e) measures
// 2,196,205 JS bytes on Node 22.23.2 with the workflow's installed
// dependencies (CSS 2,438,122, separate); the forbidden-input guard passes
// and the third-party input mix is unchanged. Re-track: the warning sits
// 795 above that measurement and the ceiling 1,795 above it.
//
// The restart recovery inbox (#17677: panel copy and state strings across
// three locales) measures 2,145,251 bytes on the merged 0c28638cc7 tree;
// combined with the Generic Webhook copy the merged 9de5d9a311 tree measures
// 2,147,405, 1,295 above the previous 2,146,100 ceiling. Main 3d75b8ee60
// measures 2,147,740; adding the mid-batch failure notice brings the current
// tree to 2,148,000. Merging the latest main and its transcript-reachable
// additions raises the measurement to 2,148,696, so the warning sits 104
// above that figure and the ceiling 904 above it. Workspace-lock scoping,
// capped-result retry guidance, and stale-callback invalidation then add 220
// bytes, bringing that tree to 2,148,976. This merge's artifact-library stub
// registration adds 46 bytes, for 2,149,022 measured bytes. The warning sits
// 713 above that measurement, while the existing ceiling retains 1,713 bytes.
//
// The workspace artifact library copy (nine keys across three locales) is
// interactive-only: managed-artifact-library-messages.transcript-stub.ts
// replaces it in transcript mode, so it contributes no document bytes. Its
// upstream branch measured 2,148,522 JS bytes with the copy inlined and
// 2,146,575 with the stub (CSS 2,423,645, separate), 46 above the 2,146,529
// lane measurement #17746 re-tracked. The forbidden-input guard passes and
// the third-party input mix is unchanged. The merged branch's ceiling follows
// the recovery-inbox measurements above, rather than lowering that branch's
// budget or reserving space for interactive-only copy.
//
// Main 73bdaa349c's declared workflow phases add 660 bytes. This tree
// measures 2,149,682 bytes of renderer JS and 2,425,151 bytes of separate
// CSS; the third-party input mix is unchanged and the forbidden-input guard
// passes. The warning and ceiling retain 713- and 1,713-byte margins.
// The merged catalog-loading tree measures 2,149,263 JS bytes, down 419,
// with 2,425,802 bytes of separate CSS and the same third-party input mix.
// The warning and ceiling keep 713 and 1,713 bytes above that measurement.
//
// A frozen-install build of a clean detached worktree at main 82a0f3031f71
// measures 2,151,147 bytes of renderer JS on Node 22.22.2, 171 above the
// previous ceiling. CI's Build unit-test tree (Linux, Node 22.x) measures
// 2,149,864 bytes. The forbidden-input guard passes. Preserve the existing
// 713- and 1,713-byte margins above the CI measurement, leaving 430 bytes
// above the local measurement.
//
// Merging main e92f3090e8 into the Arabic branch measures 2,199,754 JS bytes
// on Node 22.23.2 (CSS 2,439,556, separate); the forbidden-input guard passes
// and the third-party input mix is unchanged. Re-track: the warning sits 946
// above that measurement and the ceiling 1,946 above it.
// A paired local Node 24 build of PR head 27c2ee57 before and after merging
// main 2421ad2c measures the same 2,138,480 JS and 2,439,280 separate CSS
// bytes in both trees. This merge keeps the Arabic branch's existing cap.
//
// The machine-title provenance work after that measurement (toolFormatting's
// framing-aware classifier and its emitter/adapter wiring) is transcript
// reachable and outgrew the cap: CI measures 2,202,708 JS bytes on head
// b107d7b1d3, identically on the TUI-parity and both Managed-loop lanes, 1,008
// above the previous 2,201,700 ceiling. A local Node 22.23.2 build of that head
// measures 2,201,546, and 2,201,617 with this round's framing narrowing (+71);
// CSS is unchanged at 2,439,556 in both and the forbidden-input guard passes,
// so the ~1,162-byte spread is the install/Node difference this file already
// tracks, not new inputs. Re-track against the lane figure: the warning sits
// 992 above it and the ceiling 1,992 above it, leaving 1,921 above this tree's
// expected 2,202,779.
//
// The ChatSurface chat column (#17952) then grows the transcript dictionary
// past that ceiling: the Build lane measures 2,151,214 bytes on main
// 3911b60fc4 (run 44953143515, green) against 2,151,847 on 580108434f
// (run 44963775498), +633, with CSS unchanged at 2,427,365; the three
// subsequent main runs measure the same 2,151,847. The cause is six chat.*
// keys in the two catalogs the document entry inlines (EN and ZH-CN; zh-TW
// and RU are transcript-stubbed), the CHAT_MESSAGE_KEYS parity export, and
// the transcript-reachable pendingPermissionRevision helper. The ChatSurface
// component graph is not wired into any column and useDaemonChatController
// has no importer, so no component code reaches the document entry; the
// forbidden-input guard passes and the third-party input mix is unchanged.
// Re-track the lane measurement, preserving the 713- and 1,713-byte margins.
//
// A normal build at the measured size below is not warned; only further
// growth is warned. The identity placeholder can change byte length when it
// is replaced, so the budget measures the actual injected asset below,
// including the metadata checks: 2,155,023 bytes with ChatSurface merged.
// The latest measured merged tree re-tracks this ceiling to 1,713 bytes above
// MEASURED_DOCUMENT_RUNTIME_BYTES, and stays coupled
// to the warning threshold instead of becoming an independent literal.
const MAX_DOCUMENT_RUNTIME_BYTES = DOCUMENT_RUNTIME_WARNING_BYTES + 1_000;

// Modules that must not be reachable from the document entry, checked against
// the esbuild metafile inputs after the bundle is produced.
const FORBIDDEN_DOCUMENT_INPUTS = [
  {
    pattern: /(^|\/)node_modules\/(shiki|@shikijs)\//,
    why:
      'Shiki is unreachable in document mode (CodeBlock renders plain <pre>) ' +
      'and its Oniguruma WASM engine is blocked by the export CSP; it is ' +
      'resolved to src/document-shiki-stub.ts by the strip plugin below.',
  },
  {
    pattern: /web-shell\/dist\/index\.js$/,
    why:
      'The @qwen-code/web-shell package root drags the interactive shell ' +
      '(App, daemon providers, editor/terminal chrome) into every export. ' +
      'Import @qwen-code/web-shell/transcript instead (#11031).',
  },
  {
    pattern: /(^|\/)node_modules\/(echarts|zrender)\//,
    why:
      'The chart runtime is only reachable through the `?? () => import("echarts")` ' +
      'default inside @datafe-open/markdown-chart-echarts, which Web Shell never ' +
      'takes (MarkdownChartRenderer always passes a loadECharts). IIFE output ' +
      'cannot code-split, so that dead dynamic import was flattened in; it is ' +
      'resolved to src/document-echarts-stub.ts by the strip plugin below.',
  },
  {
    pattern:
      /(^|\/)node_modules\/(@datafe-open\/markdown-chart-table|ag-grid-community|ag-stack)\//,
    why:
      'The table data view is statically imported by ' +
      '@datafe-open/markdown-chart-react@0.4.1, but document mode never renders ' +
      'a chart (Markdown.tsx disables the integration outside the interactive ' +
      'shell), so neither the table renderer nor its AG Grid Community graph ' +
      'can run there. The import is static and IIFE output cannot code-split, ' +
      'so it was flattened into the renderer asset; `markdown-chart-table` is ' +
      'resolved to src/document-markdown-chart-table-stub.ts by the strip ' +
      'plugin below, and the two AG Grid packages are named here too so ' +
      'neither can return through another path — the same shape as the ' +
      'echarts/zrender rule.',
  },
  {
    pattern:
      /(^|\/)node_modules\/(mermaid|@mermaid-js|cytoscape)\/|web-shell[\\/]dist[\\/]mermaid\.core-[\w-]+\.js$/,
    why:
      'Exported transcripts render a ```mermaid fence as a plain <pre>, the ' +
      'same degradation CodeBlock already applies to syntax highlighting in ' +
      'document mode (#11091). Mermaid and its graph dependencies were the ' +
      'largest remaining input at ~6 MB pre-minify; `mermaid` is resolved to ' +
      'src/document-mermaid-stub.ts by the strip plugin below, and its two ' +
      'heaviest transitive graphs are named here too so neither can return ' +
      'through another path — the same shape as the echarts/zrender rule.',
  },
  {
    pattern: /(^|\/)node_modules\/(codemirror|@codemirror)\//,
    why:
      'A read-only export has no composer. CodeMirror last reached it through ' +
      'three composer-tag getters that UserMessage imported from ' +
      'hooks/useComposerCore.ts; they now live in utils/composerTag.ts, which ' +
      'is editor-free. Import from there, not from the composer hook.',
  },
];

// `shiki` and `@shikijs/*` are replaced wholesale rather than marked external:
// the renderer asset is a single IIFE bundle, so an external specifier would
// simply fail to resolve in the browser. See src/document-shiki-stub.ts for why
// this is dead code in an export.
const documentShikiStub = join(srcDir, 'document-shiki-stub.ts');
const documentEchartsStub = join(srcDir, 'document-echarts-stub.ts');
const documentMermaidStub = join(srcDir, 'document-mermaid-stub.ts');
const documentMarkdownChartTableStub = join(
  srcDir,
  'document-markdown-chart-table-stub.ts',
);
const stripDocumentDeadModules = {
  name: 'strip-document-dead-modules',
  setup(build) {
    build.onResolve({ filter: /^(shiki|@shikijs)(\/|$)/ }, () => ({
      path: documentShikiStub,
    }));
    build.onResolve({ filter: /^echarts(\/|$)/ }, () => ({
      path: documentEchartsStub,
    }));
    build.onResolve({ filter: /^mermaid(\/|$)/ }, () => ({
      path: documentMermaidStub,
    }));
    build.onResolve({ filter: /^\.\/mermaid\.core-[\w-]+\.js$/ }, (args) =>
      /web-shell[\\/]dist[\\/]/.test(args.importer)
        ? { path: documentMermaidStub }
        : undefined,
    );
    build.onResolve(
      { filter: /^@datafe-open\/markdown-chart-table(\/|$)/ },
      () => ({ path: documentMarkdownChartTableStub }),
    );
  },
};

// The web-shell transcript entry carries its scoped component stylesheet as a
// `const __qwenWebShellCss="…"` literal that injectCssModules
// (packages/web-shell/vite.lib.config.ts) prepends to the chunk, plus a
// one-line runtime injection that appends a <style> to document.head. The
// document no longer wants either: it loads the stylesheet through a
// nonce-bearing <link> in document-index.html, so this plugin lifts the literal
// into a standalone CSS asset and hands the bundler the rest. The strip is
// keyed to the generated shape (the CSS-constant line followed by the
// runtime-injection line); if injectCssModules changes shape, the build fails
// here rather than shipping a renderer that both links and injects the same
// ~2.3 MB stylesheet. That duplicate would slip past both guards further down:
// the document nonces every <style> created through document.createElement (the
// shim in document-index.html), so the CSP admits the injected copy instead of
// blocking it, and re-adding only the 367-byte injection line keeps the bundle
// inside DOCUMENT_RUNTIME_WARNING_BYTES and MAX_DOCUMENT_RUNTIME_BYTES. So this
// throw is the only guard on that path — and the createElement shim is what the
// shipped renderer's own <style> injection still depends on.
const extractedTranscriptCss = { css: undefined };
const extractTranscriptCss = {
  name: 'extract-transcript-css',
  setup(build) {
    build.onLoad(
      // Separators and the `transcript\.js$` tail are both load-bearing; see
      // transcript-css-entry.mjs (extracted so the match is unit-testable
      // without running this build).
      { filter: TRANSCRIPT_CSS_ENTRY_FILTER },
      async (args) => {
        const source = await readFile(args.path, 'utf8');
        const cssMatch = source.match(
          /^const __qwenWebShellCss=("(?:[^"\\]|\\.)*");\n/,
        );
        if (!cssMatch) {
          throw new Error(
            'Web Shell transcript entry is missing its injected component CSS ' +
              'constant; the injectCssModules shape may have changed.',
          );
        }
        const css = JSON.parse(cssMatch[1]);
        const afterConstant = source.slice(cssMatch[0].length);
        const injectionEnd = afterConstant.indexOf('\n');
        if (
          injectionEnd === -1 ||
          !afterConstant.startsWith('if(typeof document!=="undefined"')
        ) {
          throw new Error(
            'Web Shell transcript CSS runtime-injection line is missing or moved.',
          );
        }
        extractedTranscriptCss.css = css;
        return {
          contents: afterConstant.slice(injectionEnd + 1),
          loader: 'js',
        };
      },
    );
  },
};
const { version: exportTranscriptRendererPackageVersion } = JSON.parse(
  await readFile(
    join(assetsDir, '..', '..', '..', '..', 'package.json'),
    'utf8',
  ),
);
const rendererVersionPlaceholder = '__QWEN_RENDERER_BUILD_ID__';

// ponytail: 当前只发布到一个固定域名；迁移 CDN 时同步修改预览与 CSP。
function describeRendererAsset(file, contentType, contents, bytes) {
  const digest = createHash('sha384').update(contents).digest();
  const objectKey = `export-renderer/sha384-${digest.toString('hex').slice(0, 32)}/${file}`;
  return {
    file,
    contentType,
    objectKey,
    url: `https://qwen-code-assets.oss-cn-hangzhou.aliyuncs.com/${objectKey}`,
    integrity: `sha384-${digest.toString('base64')}`,
    bytes,
  };
}

// Source builds may delegate generated documents to a version that already
// publishes both renderer assets. All three values are required; CI serves the
// local assets and intentionally leaves delegation disabled.
const rendererDelegateIdentity =
  process.env.QWEN_EXPORT_RENDERER_IDENTITY?.trim() || undefined;
const rendererDelegateIntegrity =
  process.env.QWEN_EXPORT_RENDERER_INTEGRITY?.trim() || undefined;
const rendererDelegateCssIntegrity =
  process.env.QWEN_EXPORT_RENDERER_CSS_INTEGRITY?.trim() || undefined;
const rendererDelegateSchemaOverride =
  process.env.QWEN_EXPORT_RENDERER_SCHEMA_MAX_VERSION?.trim() || undefined;
if (rendererDelegateSchemaOverride && !rendererDelegateIdentity) {
  throw new Error(
    'QWEN_EXPORT_RENDERER_SCHEMA_MAX_VERSION requires QWEN_EXPORT_RENDERER_IDENTITY.',
  );
}
const exportTranscriptDocumentMaxSchemaVersion = rendererDelegateIdentity
  ? Number(rendererDelegateSchemaOverride ?? 1)
  : 2;
if (![1, 2].includes(exportTranscriptDocumentMaxSchemaVersion)) {
  throw new Error(
    `QWEN_EXPORT_RENDERER_SCHEMA_MAX_VERSION must be 1 or 2; got ${rendererDelegateSchemaOverride}. ` +
      'It must describe the delegated renderer actually pinned by the identity and SRI hashes.',
  );
}
if (Boolean(rendererDelegateIdentity) !== Boolean(rendererDelegateIntegrity)) {
  throw new Error(
    'QWEN_EXPORT_RENDERER_IDENTITY and QWEN_EXPORT_RENDERER_INTEGRITY must be set together: ' +
      'the URL is derived from the identity and the SRI hash pins that same asset, ' +
      'so one without the other produces a document that always fails closed.',
  );
}
if (
  Boolean(rendererDelegateIdentity) !== Boolean(rendererDelegateCssIntegrity)
) {
  throw new Error(
    'QWEN_EXPORT_RENDERER_CSS_INTEGRITY must be set together with the renderer delegation: ' +
      'a delegated renderer points the JS and CSS at the same published version, ' +
      'so the CSS SRI hash must describe that published asset too.',
  );
}
if (
  rendererDelegateIdentity &&
  !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?\+[0-9a-f]{16}$/.test(
    rendererDelegateIdentity,
  )
) {
  throw new Error(
    `QWEN_EXPORT_RENDERER_IDENTITY must look like <semver>+<16 hex build id>; got ${rendererDelegateIdentity}. ` +
      'It is interpolated into the renderer URL, so it is validated rather than trusted.',
  );
}
if (rendererDelegateIdentity) {
  const delegatedVersion = rendererDelegateIdentity.split('+')[0];
  // Classify the release core, not the exact tag: nightlies of an in-range core
  // (0.29.7-nightly.…) shipped both assets, while the first core that stopped
  // shipping them is 0.29.8. The emitted unpkg URL keeps the prerelease because
  // that is the only version the registry serves, so classifying on the tag would
  // reject usable nightlies while still accepting the pre-removal cores it names.
  const [major, minor, patch] = delegatedVersion
    .split('-')[0]
    .split('.')
    .map(Number);
  const belowFloor = major === 0 && (minor < 23 || (minor === 23 && patch < 3));
  const aboveCeiling =
    major > 0 || (major === 0 && (minor > 29 || (minor === 29 && patch > 7)));
  if (belowFloor || aboveCeiling) {
    throw new Error(
      `QWEN_EXPORT_RENDERER_IDENTITY version ${delegatedVersion} is outside the delegated range 0.23.3 through v0.29.7; ` +
        'only those versions published both renderer assets, so a pin outside the range produces an export that fails closed.',
    );
  }
}
if (
  rendererDelegateIntegrity &&
  !/^sha384-[A-Za-z0-9+/]{64}={0,2}$/.test(rendererDelegateIntegrity)
) {
  throw new Error(
    `QWEN_EXPORT_RENDERER_INTEGRITY must be a sha384- base64 digest; got ${rendererDelegateIntegrity}.`,
  );
}
if (
  rendererDelegateCssIntegrity &&
  !/^sha384-[A-Za-z0-9+/]{64}={0,2}$/.test(rendererDelegateCssIntegrity)
) {
  throw new Error(
    `QWEN_EXPORT_RENDERER_CSS_INTEGRITY must be a sha384- base64 digest; got ${rendererDelegateCssIntegrity}.`,
  );
}

await rm(assetsDistDir, { recursive: true, force: true });
await mkdir(assetsDistDir, { recursive: true });
await rm(join(generatedDir, 'exportHtmlTemplate.ts'), { force: true });

const documentBuildResult = await build({
  entryPoints: [join(srcDir, 'document-main.tsx')],
  bundle: true,
  minify: true,
  // esbuild escapes every non-ASCII character in a string literal by default
  // (`charset: 'ascii'`), and this bundle carries the Web Shell's translation
  // table for both locales, so `"\u4F60"` costs six bytes where the character
  // is three in UTF-8. The escaped and literal forms are the same string value
  // to the parser, and every path that serves this asset decodes it as UTF-8 —
  // the document that loads it declares `<meta charset="UTF-8">`, and unpkg
  // serves it as `application/javascript; charset=utf-8` — so this is bytes
  // returned without changing what the renderer renders. Local main at
  // bfa7a2f52e measured 2,049,210 bytes with the default; this emits 1,956,663.
  charset: 'utf8',
  write: false,
  metafile: true,
  plugins: [stripDocumentDeadModules, extractTranscriptCss],
  outfile: join(assetsDistDir, 'export-transcript-document.js'),
  platform: 'browser',
  format: 'iife',
  target: ['chrome120'],
  legalComments: 'none',
  loader: { '.css': 'css' },
  define: {
    'process.env.NODE_ENV': '"production"',
    __QWEN_HTML_EXPORT__: 'true',
    __EXPORT_TRANSCRIPT_RENDERER_VERSION__: JSON.stringify(
      rendererVersionPlaceholder,
    ),
    __EXPORT_TRANSCRIPT_MAX_BLOCKS__: String(exportTranscriptMaxBlocks),
    __EXPORT_TRANSCRIPT_MAX_ENVELOPE_BYTES__: String(
      exportTranscriptMaxEnvelopeBytes,
    ),
  },
});

// esbuild lowers import.meta to {} under iife, and the export document
// evaluates the bundle top-level, so any stray import.meta read (e.g.
// import.meta.env) would throw in every exported file. Tolerate exactly the
// deliberate guarded read inside the prebuilt web-shell transcript entry and
// fail on anything else. No logLevel/logOverride here: silencing the warning
// class would also hide every other warning this build emits, and
// logOverride 'silent' would empty result.warnings and vacate this check.
const unexpectedImportMeta = findUnexpectedImportMeta(
  documentBuildResult.warnings,
);
if (unexpectedImportMeta.length > 0) {
  throw new Error(
    'export-transcript-document build: unexpected import.meta use in ' +
      unexpectedImportMeta.join(', '),
  );
}

const documentJsBundle = documentBuildResult.outputFiles.find((file) =>
  file.path.endsWith('.js'),
);
const documentCssBundle = documentBuildResult.outputFiles.find((file) =>
  file.path.endsWith('.css'),
);
if (!documentJsBundle || !documentCssBundle) {
  throw new Error('Failed to generate document export bundles.');
}
if (!extractedTranscriptCss.css) {
  throw new Error(
    'Failed to extract the Web Shell transcript stylesheet: the ' +
      'extract-transcript-css plugin never matched dist/transcript.js.',
  );
}
// Re-measuring the budget should not require editing this file. The size line
// below says *how much*; this says *what of*, which is the question a
// regression actually raises.
const documentInputs = documentBuildResult.metafile.inputs;
const inputBytesByPackage = new Map();
for (const [input, { bytes }] of Object.entries(documentInputs)) {
  const match = input.match(/(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//);
  const key = match ? match[1] : 'first-party';
  inputBytesByPackage.set(key, (inputBytesByPackage.get(key) ?? 0) + bytes);
}
const topInputs = [...inputBytesByPackage]
  .sort(([, left], [, right]) => right - left)
  .slice(0, 8)
  .map(([name, bytes]) => `${name} ${bytes}`)
  .join(', ');
console.log(`Document export top inputs (pre-minify bytes): ${topInputs}`);
if (process.env.EXPORT_HTML_METAFILE) {
  await writeFile(
    process.env.EXPORT_HTML_METAFILE,
    JSON.stringify(documentBuildResult.metafile),
  );
  console.log(
    `Document export metafile written to ${process.env.EXPORT_HTML_METAFILE}`,
  );
}

const forbiddenInputs = Object.keys(documentInputs)
  .map((input) => ({
    input,
    rule: FORBIDDEN_DOCUMENT_INPUTS.find(({ pattern }) => pattern.test(input)),
  }))
  .filter((entry) => entry.rule);
if (forbiddenInputs.length > 0) {
  const reasons = [...new Set(forbiddenInputs.map(({ rule }) => rule.why))];
  const examples = forbiddenInputs.slice(0, 5).map(({ input }) => `  ${input}`);
  throw new Error(
    `The document export bundle reached ${forbiddenInputs.length} forbidden input(s):\n` +
      `${examples.join('\n')}\n` +
      `${reasons.map((why) => `- ${why}`).join('\n')}`,
  );
}

const transcriptCssBytes = Buffer.byteLength(extractedTranscriptCss.css);
const rendererBuildId = createHash('sha256')
  .update(documentJsBundle.contents)
  .digest('hex')
  .slice(0, 16);
const localRendererVersion = `${exportTranscriptRendererPackageVersion}+${rendererBuildId}`;
const placeholderCount = countSubstringOccurrences(
  documentJsBundle.text,
  rendererVersionPlaceholder,
);
if (placeholderCount === 0) {
  throw new Error('Document renderer build identity placeholder is missing.');
}
// Delegation changes generated documents, not the identity of this asset.
const documentJs = documentJsBundle.text.replaceAll(
  rendererVersionPlaceholder,
  localRendererVersion,
);
const documentRendererJsBytes = Buffer.byteLength(documentJs);
const runtimeBudget = evaluateDocumentRuntimeBudget({
  emittedBytes: documentRendererJsBytes,
  packageVersion: exportTranscriptRendererPackageVersion,
  placeholderCount,
  warningBytes: DOCUMENT_RUNTIME_WARNING_BYTES,
  maxBytes: MAX_DOCUMENT_RUNTIME_BYTES,
});
console.log(
  `Document export renderer JS is ${documentRendererJsBytes} bytes; ` +
    `component CSS moved to export-transcript-document.css is ${transcriptCssBytes} bytes`,
);
const prereleaseBudgetDetail =
  runtimeBudget.prereleaseSuffixBytes > 0
    ? ` (${runtimeBudget.budgetBytes} bytes excluding ${runtimeBudget.prereleaseSuffixBytes}-byte prerelease version suffix)`
    : '';
if (runtimeBudget.exceedsMax) {
  throw new Error(
    `Document export renderer JS is ${documentRendererJsBytes} bytes${prereleaseBudgetDetail}; expected <= ${MAX_DOCUMENT_RUNTIME_BYTES}. ` +
      'Every reader of an exported file downloads and compiles this asset before the ' +
      'transcript renders; import only what the transcript needs ' +
      '(see packages/web-shell/client/transcript.ts) or raise the budget deliberately.',
  );
}
if (runtimeBudget.exceedsWarning) {
  console.warn(
    `Document export renderer JS${prereleaseBudgetDetail} exceeds the ${DOCUMENT_RUNTIME_WARNING_BYTES}-byte warning threshold`,
  );
}
const jsAsset = describeRendererAsset(
  'export-transcript-document.js',
  'application/javascript; charset=utf-8',
  documentJs,
  documentRendererJsBytes,
);
const cssAsset = describeRendererAsset(
  'export-transcript-document.css',
  'text/css; charset=utf-8',
  extractedTranscriptCss.css,
  transcriptCssBytes,
);
const exportTranscriptRendererVersion =
  rendererDelegateIdentity ?? localRendererVersion;
const documentRendererIntegrity =
  rendererDelegateIntegrity ?? jsAsset.integrity;
const documentRendererCssIntegrity =
  rendererDelegateCssIntegrity ?? cssAsset.integrity;
// Delegated builds point at a renderer already published to npm/unpkg. The
// delegated identity must name a version published before the renderer left
// the npm tarball (0.23.3 through v0.29.7). Local builds publish to OSS and
// derive content-addressed URLs from their own SRI digests.
const documentRendererUrl = rendererDelegateIdentity
  ? `https://unpkg.com/@qwen-code/qwen-code@${exportTranscriptRendererVersion.split('+')[0]}/export-transcript-document.js`
  : jsAsset.url;
const documentRendererCssUrl = rendererDelegateIdentity
  ? `https://unpkg.com/@qwen-code/qwen-code@${exportTranscriptRendererVersion.split('+')[0]}/export-transcript-document.css`
  : cssAsset.url;
if (rendererDelegateIdentity) {
  console.log(
    `Document export delegates its renderer to ${documentRendererUrl} ` +
      `(this build's own asset is ${localRendererVersion})`,
  );
}

const faviconSvg = await readFile(join(srcDir, 'favicon.svg'), 'utf8');
const faviconData = encodeURIComponent(faviconSvg.trim());
const documentTemplate = await readFile(
  join(srcDir, 'document-index.html'),
  'utf8',
);

// Function-form replacers preserve `$&`/`$'`/`` $` `` sequences in generated
// CSS instead of interpreting them as replacement patterns.
const documentHtmlOutput = documentTemplate
  .replace('__DOCUMENT_INLINE_CSS__', () => documentCssBundle.text.trim())
  .replace('__DOCUMENT_RENDERER_URL__', () => documentRendererUrl)
  .replace('__DOCUMENT_RENDERER_INTEGRITY__', () => documentRendererIntegrity)
  .replace('__DOCUMENT_RENDERER_CSS_URL__', () => documentRendererCssUrl)
  .replace(
    '__DOCUMENT_RENDERER_CSS_INTEGRITY__',
    () => documentRendererCssIntegrity,
  )
  .replace('__FAVICON_DATA__', () => faviconData);

// A dropped or renamed .replace() above would otherwise still exit 0 and
// ship a template that throws at view time.
const documentResidualPlaceholder =
  /__(DOCUMENT_INLINE_CSS|DOCUMENT_RENDERER_URL|DOCUMENT_RENDERER_INTEGRITY|DOCUMENT_RENDERER_CSS_URL|DOCUMENT_RENDERER_CSS_INTEGRITY|FAVICON_DATA)__/.exec(
    documentHtmlOutput,
  );
if (documentResidualPlaceholder) {
  throw new Error(
    `Unreplaced placeholder ${documentResidualPlaceholder[0]} in document export HTML template.`,
  );
}

const documentTemplateModule = `/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 *
 * This HTML template is code-generated; do not edit manually.
 */

export const DOCUMENT_HTML_TEMPLATE = ${JSON.stringify(documentHtmlOutput)};
export const EXPORT_TRANSCRIPT_RENDERER_VERSION = ${JSON.stringify(exportTranscriptRendererVersion)};
export const EXPORT_TRANSCRIPT_DOCUMENT_MAX_SCHEMA_VERSION: 1 | 2 = ${exportTranscriptDocumentMaxSchemaVersion};
export const EXPORT_TRANSCRIPT_RENDERER_LIMITS = Object.freeze({
  maxBlocks: ${exportTranscriptMaxBlocks},
  maxEnvelopeBytes: ${exportTranscriptMaxEnvelopeBytes},
});
`;

await writeFile(join(assetsDistDir, 'document.html'), documentHtmlOutput);
await writeFile(
  join(assetsDistDir, 'export-transcript-document.js'),
  documentJs,
);
await writeFile(
  join(assetsDistDir, 'export-transcript-document.css'),
  extractedTranscriptCss.css,
);
await writeFile(
  join(assetsDistDir, 'export-transcript-renderer-manifest.json'),
  `${JSON.stringify({ assets: [jsAsset, cssAsset] }, null, 2)}\n`,
);
await writeFile(documentTemplateModulePath, documentTemplateModule);
