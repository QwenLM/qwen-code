# Query-time native LSP document synchronization (PR1)

[English](lsp-disk-document-sync.md) | [简体中文](lsp-disk-document-sync.zh-CN.md)

Native LSP queries previously opened each URI once and never refreshed its text.
The service owns a per-server, per-connection map of delivered disk text and
version. Before location and document queries, it reads the target file and
sends only the required notification. Versions start at 1 on each connection
and increase on delivery of changes, including forced warmup. A new connection
discards its predecessor's state; configuration reload replays current disk text
for restarted servers and retains unchanged servers' state.

Saved changes from edit/write tools, hooks, shell commands, or manual editors
are covered when that target is next queried, regardless of the writer. Unsaved
buffers and edit-time feedback are not covered. #3170's edit-time `didSave` work
is complementary; #3029's push-diagnostics fallback is described below, and
#11418 documentation updates remain separate.

Initialization retains only `textDocumentSync`. Numeric Full/Incremental imply
open/close support; options honor `openClose` and `change` independently. Full
sends the new text. Incremental replaces the entire previous document range,
using UTF-16 code units and treating CRLF, LF, and CR as line breaks. None or an
absent capability does not authorize change notifications. Only notification sends that do not throw record a snapshot (not a server ACK). A server without `openClose` receives
neither `didOpen` nor orphan `didChange`; it retains ownership of disk loading
and remains queryable after edits. If a client-opened file changes without change
support, synchronization raises an unsupported-sync error and skips the request.
Read and unsupported-change failures close the opened document, release its text,
and fail the observing call. Unsupported changes park the URI for a later reopen
with current disk text. A failed close retains a pending-close error, version and
read-failure count; subsequent synchronization (including workspace diagnostics) retries the
close before any reopen. A successful close allows later calls to recover. Versions
remain monotonic across same-connection close/reopen, including identical text.
Only connection replacement resets versions. Ordinary thrown change sends retain
the prior snapshot and retryable version. No send return is an acknowledgement.

TypeScript warmup delegates delivery to the same service helper. Forced warmup
sends a capability-supported `didChange` even for unchanged text, advancing its
version without duplicate `didOpen`. Already-current supported warmup still settles without warning. If no notification
is supported (including forced unchanged warmup without change support), the
manager warns with the server and capability and records the warmup attempt to
avoid repeated discovery scans. Actual callback/read/send failures are caught
and leave the handle retryable, including after a failed forced attempt. A delayed
warmup cannot mark a replacement connection warm. Normal unchanged queries send nothing. Only
new opens trigger document-query delay/retry; changes do not. Workspace symbol
warmup distinguishes finding a usable file from sending an open: a disk-reading
server still gets indexing delay and empty-result retry when a file is available,
consistently across calls. With no warmup file, both are skipped. Reload replay
settles only when notifications were delivered.

Call hierarchy items carry an optional client `documentRevision` field, echoed
unchanged through the tool's JSON and native client. Native incoming/outgoing
calls require valid provenance rather than applying stale offsets to fresh text.
A small HMAC over the actual normalized LSP item parameters, server name, text digest,
and delivered version binds the item to a concrete connection. Signing recursively
sorts JSON object keys while preserving array order, so equivalent tool JSON is
accepted regardless of key order while changed values remain invalid. A `WeakMap`
holds one random secret per connection, not an issued-item registry. The client
field is never forwarded to the language server. Captured pre-request snapshots
are checked against disk, delivered version, active handle and connection before
signing results; for these pre-request snapshots, sibling synchronization or
replacement cannot certify an old response as new. Incoming/outgoing calls validate before and after warmup and
again after the request. Stale, missing, modified or unknown provenance rejects
with an actionable “prepare call hierarchy again” tool failure, never “no calls”.
Cross-file prepare results are certified only when their file already has a
pre-request snapshot that remains fresh. Otherwise they stay unsigned, even when
readable after the response: a post-response read cannot establish which text the
server used. Traversal of an unsigned item names its own URI and requires prepare
at a current location there. Signing sends no notification and issues no
supplemental request. The query target is
still snapshotted before its request and bound to the original handle/connection
across awaits.
Returned offsets are never used for automatic prepare, nor are names guessed.
Nested incoming/outgoing items get provenance only when their file was observed
before the request; unobserved nested files remain displayable, but need explicit
prepare at a current location before traversal. Unrelated drifted or unreadable nested files also remain unsigned without dropping
healthy siblings. Root freshness and connection changes still reject the whole
request, even for an empty result or request error. Non-file URIs remain unsigned
and report “cannot be traversed; prepare at a file location instead”, not a
retryable stale error. Ordinary non-file requests pass through unchanged.

## Push diagnostics fallback

Pull diagnostics remains the primary path. The client advertises
`textDocument.publishDiagnostics` and keeps the latest notification per server
connection and URI. A `-32601` reply to `textDocument/diagnostic` reads that
cache. When the cache has no report and the server can own the file, the query
waits for the matching notification instead of sampling after a fixed delay.
All `-32601` servers in one query share a single two-second wait budget and
wait in parallel, so additional silent servers do not extend the query. A
cached report is read immediately without consuming that budget; once the
shared budget is exhausted, a remaining server is refused without waiting. A
server that the file provably excludes reads only an already-cached report for
an opened document and skips the wait. The connection, server status and
handle-map guards are checked after the wait and before deciding that a missing
report is an unsupported pull. An empty cache is not evidence that the file is
clean, so the existing unsupported refusal remains. A pushed empty report is a
clean answer, not an unsupported pull. Every other pull failure still rejects:
the cache never hides a crash, timeout or malformed report.

Only documents the client opened may be served from the cache. A report for a
URI with no open document has no lifecycle record to invalidate it after the
file changes on disk, so it is dropped when read. A server that supports no
open/close notification also drops the entry before the no-notification
return. Reports whose version does not match the delivered document are
ignored when received. The cache is connection-local and capped at 1000
entries. When full, untracked entries are evicted first, then the oldest
entry. `didOpen`, `didChange`, `didClose`, stop, restart and reconnect discard
the affected entries. `workspaceDiagnostics` replays cached reports for
delivered documents from `-32601` servers after parsing each URI with
`fileURLToPath()` and checking the normalized path against the workspace. It
never uses a raw URI prefix match and does not claim complete workspace
coverage. Before replaying, it waits for tracked documents the server can own
that have no cached report yet, under the same shared per-query two-second
budget and in parallel with other waiting servers. A non-empty pushed report whose
entries all fail normalization is a failure, not a clean workspace. An empty
pushed report is a clean answer and is not blamed as an unsupported pull. The
result covers documents the client opened, not files the server analyzed
without the client opening them.

## Boundaries

- Workspace symbols remain warmup-only. Optional warmup failures log and do not
  cancel symbol search. Successful disk-reader discovery is connection-local;
  readability is rechecked without retaining delivered text, removed candidates
  trigger rediscovery and missing candidates are not negatively cached. Workspace diagnostics additionally
  synchronize already tracked documents for each queried server, inside the
  result-limited loop (default limit 100). They neither discover more documents
  nor synchronize servers skipped after the limit. Tracked means delivered on this
  connection or parked by an earlier connection change or recoverable synchronization failure; the reload snapshot and the
  sweep use the same union, and the reload's clear consumes the parked set.
  Reconnection resync opens every
  tracked URI, then settles once on new opens only (no delay for didChange).
  Replacement during that await rejects rather than querying an unsynchronized
  connection. A fixed delay does not prove server analysis has completed. Pending closes are retried without rediscovering documents. The tool's optional top-symbol
  reference lookup is document-targeted and also synchronizes.
- No file watchers, edit-time feedback, IDE buffers, installation, workspace-wide
  dependency freshness, or a broader diagnostic push/pull redesign than the
  fallback described above. Reads observe disk snapshots, not an atomic
  transaction with concurrent external writers. For disk-reading servers,
  unchanged text has no client-delivered version; external edits that return to
  identical text between observations cannot be detected.
- Document and workspace diagnostics reject synchronization failures even after
  an earlier server returned diagnostics. Workspace synchronization failures
  (unreadable/deleted tracked files, thrown sends, or unsupported changes) escape
  the ordinary pull-request catch; no empty or partial success is returned. A
  tracked URI remains parked after its first failed read, including ENOENT. Its
  second consecutive failed read drops only that URI from the parked set; both
  observing diagnostic calls reject. The shared synchronization helper applies
  this bound to ordinary queries, warmup and sweeps, counting
  actual reads rather than calls. A successful read resets the count, and a new
  connection resets counts and versions. An untracked, unreadable first query
  does not create a replay obligation. After eviction, later sweeps can proceed;
  a successful document-targeted query is needed to track the restored file again.
  Eviction retains the same-connection version and any pending close. Unsupported
  changes and thrown sends do not consume read retries. Configuration-reload
  replay still consumes the parked set before delivery; retaining failed reload
  deliveries remains deferred. The manager catches internal TypeScript
  warmup errors; failure of a different warmup file does not prevent querying a
  synchronized target. Propagated failures reach the tool's existing failure
  message rather than claiming a clean or complete result. Successful empty
  diagnostics still display as clean. For the two diagnostics pulls the error
  result design is now in place: a failed pull and an unusable response (no
  response, or reported items none of which survive normalization) are
  recorded per server. A `-32601` refusal is not a failure: the server never
  implemented the pull, so it is recorded on a separate `unsupported` ledger
  that never vetoes on either leg. A document answer is refused for it only
  when the refusing server declares the queried extension and no answering
  server owns it. A workspace query has no queried file and so no extension to
  attribute a refusal to: the refusal neither vetoes a sibling's report nor
  excuses one, and appears only in a rejection the gate already owes to
  another cause. A document query that
  retrieves nothing rejects when a recorded failure belongs to a server the
  queried file does not exclude, when a declared owner's refusal stands
  unbacked, or when a server that could own the queried file was unreachable;
  the tool surfaces the rejection as `ToolErrorType.EXECUTION_FAILED`. An
  authoritative empty report is clean only when it is both relevant and, for an
  extension the tables or an explicit mapping can place, positively owned; a
  file whose extension neither can place (an unknown extension without a
  mapping, or an extensionless name) has no decidable owner
  and is judged on relevance alone, as it was before ownership became a
  requirement. A non-`file:` URI (`jdt://…`) reaches the same undecidable case
  by another route: `synchronizeDocument` returns before sending any `didOpen`,
  so the server answers for a document it was never sent, and the pass-through
  is kept rather than refused, because refusing would break servers that
  diagnose their own virtual documents. Its empty answer is therefore surfaced
  as clean on relevance alone — as it was before this change, so it is a
  pre-existing fail-open on the merge base rather than a regression, and no
  scan can distinguish it from a genuinely clean render. That kept pass-through
  is pinned at the same gate as the unplaceable-extension case, so a later
  ownership change cannot silently turn it into a refusal. Whether such an answer
  should instead be labelled unbacked is an open ruling, not something this
  change settles. Relevance is decided against every extension the diagnostics
  tables can place — the language-ID mapping, the diagnostics-local alias rows
  and the identity-mapped language IDs — and the JS/TS family widening is
  one-directional: a `typescript` declaration covers the JavaScript side, while
  a `javascript`-only declaration cannot claim `.ts` or `.tsx`. The rejection
  names which condition failed: a failure, refusal, or unreachable owner is
  named when possible; otherwise it distinguishes a server that answered but
  could not be attributed from the case where no configured server covers the
  file. A server that could never own the queried file does not veto a document query;
  a workspace query refuses an unbacked clean report while any configured
  server is unreachable, and while any pull failed for a reason other than a
  refusal. A server that finishes starting while a query is in flight is asked
  before that decision, not reported as unreachable: each pull re-reads live
  handle state and appends whatever became ready, and only handles not queried
  yet are added, so the pass is bounded and cannot repeat a server. A handle
  whose readiness becomes observable only after the last such read still vetoes
  as never asked. That relevance rule excuses a server from vetoing
  _another_ server's answer, never from being the only answer: a document
  query that no queried server answered rejects even when every recorded
  failure belongs to a server the queried file excludes. Other request/pull
  catches and public
  query catches other than hierarchy provenance handling are unchanged and can
  return empty arrays or null; these are **not evidence of clean diagnostics**.
- Notification delivery is not acknowledged by the transport. This change does
  not redesign asynchronous writes/closed connections.

### Explicit diagnostic ownership

An `extensionToLanguage` key is direct ownership evidence even when it is not
in the built-in extension tables. Such an extension is attributable across the
configured servers, so a foreign empty answer cannot replace its owner's
missing answer, and a failed foreign server cannot veto that owner's clean
report. Explicit keys must match the document synchronization lookup (the
lowercase extension, with or without its leading dot). This change does not
introduce whitespace normalization; mapping values still contribute recognized
language aliases. The diagnostics-local tables include common secondary
extensions such as `.mts`, `.h`, and `.pyi`. A non-empty, whitespace-free
language ID outside those tables owns its same-named extension unless it is also
the configured server name; that distinction admits live language IDs without
maintaining a closed allowlist while preserving the conservative treatment of
malformed declarations and server-name keys. Without any recognized declaration
or explicit mapping, a server-name key remains unknown and keeps its
conservative veto. Unknown extensions without an explicit mapping retain the
fallback above. Workspace-symbol warmup selection is unchanged.

Known limitation: ownership remains fail-closed when an attributable extension
cannot be reached from a server's declared language ID through the built-in
tables or an explicit mapping. A healthy server using an unlisted alias can
therefore have an authoritative clean answer refused (for example, a `pyright`
language ID serving `.pyi`). This change does not resolve that provenance gap or
change the fail-closed behavior; choosing between carrying configuration
provenance and relaxing the ownership requirement requires a separate
maintainer decision.

The consumers are diagnostic ownership accounting, failure and unsupported
attribution, initial unavailable-server reporting, newly-ready selection, and
the final unreachable-server veto. Attribution is evaluated against live
configuration at the final decision, and newly-ready owners' answers are counted
even if their extension was unknown when the query began. Workspace diagnostics
have no file extension and retain their existing relevance semantics. Regression
tests cover custom mapping ownership, foreign vetoes, unnormalized and unknown
declarations, owners added during a query, and the unchanged unknown-extension
fallback.

## Costs

Synchronizable target queries read and compare complete disk text even when size
and mtime are unchanged. Non-notifiable, untracked ordinary targets skip that
read; hierarchy provenance still observes disk. Retained snapshots cost memory proportional to delivered
documents per server connection until tracking is cleared. Hierarchy requests
reuse immutable snapshot text digests and capture references once per traversal.
Each pre-warmup/post-warmup/post-response/error checkpoint reobserves disk;
per-result batches share only synchronous per-URI observations, never across awaits.
HMACs remain per item and include canonical parameters, text digest and version; connection
secrets are weakly held, with no growth per issued item. Unchanged normal queries
send no notification. Both Full and Incremental send all new text; Incremental
also scans old text for its range. A minimal diff is an upgrade only if large-file
measurements justify it. The 20-item same-URI traversal test requires three target reads (one at each
happy-path checkpoint), not one per item; error paths add a fresh observation.
After prepare, 20-item traversal constructs 23 small HMACs (3 root validations
plus 20 items), and hashes text zero times for the retained snapshot, once for
an untracked disk-reader snapshot. These are test assertions, not real-server
latency guarantees.
This is an observation-bound guarantee, not atomicity against external writers.

## Verification and filenames

Focused tests cover all ten document query routes, unchanged/changed text,
per-URI versions (both B then A edited on one connection), numeric/options sync
kinds, UTF-16/CRLF replacement, connection replacement, scoped configuration
replay, stale queries resuming after reload, warmup delivery and recovery,
TSX language precedence, read/send failures including a failed second-document
open, exact request URI/position, same-size edits with restored mtime, and a
separate process saving the target. Hierarchy tests exercise JSON tool roundtrip,
nested items, line-shifting edits, sibling queries, disk-reading servers and
in-flight response races. Workspace diagnostic ordering, result-limit scoping,
and symbol retries are pinned. Actual-client/tool tests reject deleted tracked
files, thrown sends, and unsupported workspace changes, including after an
earlier server returned results. Other (non-diagnostics) request/pull catches
are preserved; the two diagnostics pulls now reject a failed or unusable pull
instead, pinned by `rejects a failed diagnostics pull instead of reporting
clean` and its workspace twin. Initialization tests exercise capability
production through startup.
Mutation checks must kill each named mutant, all in `native-lsp-service.ts`
unless another file is named, with the listed test going red: R1-5,
`ensureDocumentSynchronized` returns a constant `true` instead of the open flag
(`does not delay or retry an empty query after didChange`); R1-6, the manager
warmup catch in `lsp-server-manager.ts` rethrows instead of returning
(`contains TypeScript warmup callback failures`); R1-8, the snapshot write moves
before the `didOpen` send (`retries a failed second-document didOpen at version
1`); R1-10, hover sends the end position instead of the start (`sends the
requested hover URI and start position`); R1-11, synchronization reads the first
tracked document instead of the requested URI (`keeps text and versions
independent for two documents`); R1-12, the delegated language ID loses
precedence over the extension-derived one (`preserves the extension-derived
language ID in a TSX-only warmup`); R1-13, reload also clears the untouched
server's tracking (`retains the unchanged server snapshot when only its sibling
reloads`); R1-15, forced warmup passes `false` instead of the force flag
(`forces unchanged TypeScript warmup with a monotonic didChange before retry`).
R1-14 is the negative control: raising `DEFAULT_LSP_WARMUP_DELAY_MS` to 300 in
`constants.ts` must leave `preserves replayed snapshots` green. The refusal
gate adds four more: the `rust` row leaves `DIAGNOSTIC_LANGUAGE_ALIASES`
(`lets a -32601 refusal from the rust owner veto a non-owner empty answer`);
`declaredOwnerExtensions` gains the JS/TS family widening (`does not let a
javascript-only answerer back a typescript refusal`);
`declaredDiagnosticExtensions` stops reading the `extensionToLanguage` values
(`clears a clean answer through a partial extensionToLanguage mapping` and
`names the failed owner a partial mapping leaves unanswered`); the second
rejection names the unfiltered `failures`/`unsupported` ledgers (`does not
blame an irrelevant server whose pull resolved to nothing`). The attribution
split adds two more: reverting the `serverDeclaredIrrelevant` guard to
`KNOWN_DIAGNOSTIC_EXTENSIONS` (`does not let a failed sibling veto a clean
answer for a placeable extension`, and the `pyright` row of `refuses an empty
answer with no attributable owner from` goes red); requiring ownership when an
extension is not attributable (`keeps a clean answer from the declared owner`,
the `Dockerfile` row, and `keeps a clean answer for a non-file URI the tables
cannot place`). The workspace leg and the
attribution tables add four more: the workspace catch routes `pullUnsupported`
back into `failures` (`keeps a clean workspace report from the pull-capable of
two servers`, `does not treat a lone -32601 workspace refusal as a failed
pull`, and `names a -32601 workspace refusal beside the failure that did
veto`); `serverDeclaredIrrelevant`'s attribution predicate returns to
`KNOWN_DIAGNOSTIC_EXTENSIONS` / `DIAGNOSTIC_LANGUAGE_IDS` (`does not let a
downed kotlin sibling veto a clean answer it cannot own`, and the `kotlin` row
of `refuses an empty answer with no attributable owner from` goes red);
`declaredDiagnosticExtensions` widens all four JS/TS family IDs again
(`does not let a downed javascript sibling veto a clean answer it cannot own`
and its `javascriptreact` twin); the document leg drops the queried `uri` from
its `unreachableDiagnosticServers` call (`does not let a downed python sibling
veto a clean answer it cannot own`, with the identity-mapped rows). The
late-ready retry adds one: dropping either leg's `pending.push` of
`newlyReadyDiagnosticHandles` (`asks a server that became ready during the
diagnostics query before deciding` for the document leg, its
`workspaceDiagnostics` twin for the sweep).

Explicit ownership adds six focused mutations: restoring a closed self-naming
ID allowlist (`accepts self-naming ownership omitted from the attribution
allowlist`);
restoring inherited-prone mapping reads (`does not treat inherited mapping key`);
removing the secondary TypeScript, JavaScript, C/C++, or Python rows (`keeps a
failed owner as a veto for mapped` and the `.mts` refusal case); restoring the
trim filter for mapping keys (`matches ownership to an untrimmed mapping key`);
deleting the dotless mapping lookup (`accepts a dotless mapping key from the
config loader`); and selecting terminal wording from `answeredRelevant` instead
of `answeredAny` (`reports an answering foreign server as unattributed`).

The touched service and manager and their collocated unit tests were renamed to
kebab-case per AGENTS.md. Their barrel exports, native client type imports,
integration test, and direct E2E harness imports were updated. Public class names
and root barrel export names are unchanged; import-only legacy files were not
renamed. Old PascalCase subpath imports no longer resolve. The public manager
warmup method now requires a synchronization callback returning delivery status
(`boolean`) and returns `Promise<void>` instead of `Promise<string | undefined>`.
The optional `documentRevision` field preserves item shape compatibility, but
native traversal of legacy items without provenance now explicitly fails and
requires prepare again. Repository callers are migrated; external compatibility
policy remains subject to maintainer confirmation.
