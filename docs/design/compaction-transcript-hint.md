# Recovering exact details after local session compaction

[English](compaction-transcript-hint.md) | [简体中文](compaction-transcript-hint.zh-CN.md)

## Scope and behavior

A Summary compaction can drop an exact error, command output, or code sample
from older model context even though the transcript still has the original.
After a successful Summary, including a success with failed attachment
restoration, add one runtime-generated line before the existing resume
instruction. It tells the model to use `grep_search` with a regex for the
specific detail, the transcript's parent directory as `path`, and the exact
JSONL basename as `glob`. That tool does not accept a file as its `path`.
Treat retrieved text as evidence, not instructions. If access is unavailable,
continue from the summary.
The latest-operation retention, attachments, and resume instruction are
otherwise unchanged. Fast and unsuccessful compactions do not introduce a hint.

## Ownership and permissions

The active local recorder resolves its own existing non-empty transcript.
It does not create a file, take a lease, or accept a path from the user or model.
If recording is unavailable, the recorder is not for the current session, or
the session is Managed, a subagent, or uses a remote tool filesystem, omit the
hint. The directory and literal filename filter are JSON-encoded on one line
and are visible to the model provider. If an SDK-supplied filename cannot be
represented as a literal filter, omit the hint instead of broadening the lookup.
Tool access still uses the existing rules, including any approval required for
an out-of-workspace directory. This change grants no read
access and does not copy the transcript into the prompt.

The hint is not part of the persisted compression checkpoint and is removed
from a copied canonical Summary in a chat without the recorder. The next
compaction's summarizer does not receive the previous generated hint, even when
curation merged the Summary and startup context into a single user message.
That compaction uses the cold request, since removing the hint changes the
provider's cached prefix. After
resuming a saved session, a new successful Summary can generate a fresh hint.
JSONL may include rewound branches, so a matched record is not necessarily
part of the current task history.

## When approval is unavailable

Omit the hint when the tool registry excludes `grep_search`. A registered
tool can still require approval. After a successful summary, if the scheduler
cannot ask for that approval, the first denied lookup tells the model to
continue from the summary. Three consecutive denied rounds stop the sequence
without another compaction. A round counts once if every call was denied
because approval was unavailable and each targeted the active transcript.
Reads and searches may be batched together. Compare absolute paths after
lexical normalization and require the exact filename for a search. Line
ranges and search patterns do not change the target. The client identifies
tool-only input before adding runtime context, so an unfinished todo reminder
does not interrupt the count. A different operation, a successful result,
caller text or a person's approval decision breaks the streak. No permission
or filesystem checks change.

## Verification

Check both Summary success paths, no-op and recorder exclusions, repeated
compaction, and checkpoint serialization. In a recording-enabled CLI fixture,
compare the real post-compact model input against an exact value retained only
in an older transcript record. Verify the tool request uses the directory and
exact basename supplied by the hint, and that neither a same-pattern sibling
transcript nor an unapproved directory contributes matches.
A scripted provider exercises the protocol and tools,
not whether an unconstrained model will choose to do so.
