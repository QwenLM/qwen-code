# Settings write-back for the new CLI

[English](qwen-settings-writeback.md) | [简体中文](qwen-settings-writeback.zh-CN.md)

Status: implemented in two PRs. The second one adds `providers` and model
routing.

## Problem

The new CLI (`packages/qwen`, on the Harness kernel) and 0.28 (`qwen serve`, Web
Shell, VS Code) share `~/.qwen/settings.json` but name many settings
differently. The kernel wrote only its own keys, which 0.28 does not read. At
startup the new CLI also copied 0.28 values to the new keys on disk, and a new
key always wins, so later 0.28 edits were ignored.

## Decisions

- A setting that has a 0.28 key is stored only under that key. The new key
  exists in memory.
- A value 0.28 cannot express, such as permission mode `dont_ask`, is stored
  under the new key, which wins on read. The 0.28 key is left alone. Once the
  value is expressible again, the 0.28 key is written and the new key removed.
- Deleting a new key deletes the 0.28 key too, even when the two differ: a reset
  must not bring back a hidden value such as `yolo`. Only a 0.28 value the
  kernel cannot represent, such as a preset status line, stays.
- A new API key is stored in the `env` block of the user file. 0.28 entries refer
  to it by `envKey`; a provider that stays whole under `providers` refers to it as
  `${VAR}` in `apiKey`. A key that was resolved from a variable goes back to that
  reference.
- When a file has both keys with the same value, the new key is dropped at
  startup (user file) or at the next write. When they differ, the new key stays
  until that setting is written.
- Project and local files follow the same rules, with two exceptions. Permission
  mode, HTTP hook URLs and cross-session inbound migrate only from the user
  file, so in the other files they keep the new key: under the 0.28 key the new
  CLI could not read its own setting back. `providers` and routing written there
  also stay under the new key. Such a file may be committed, so nothing moves a
  key within it, and its keys are not resolved from the environment.
- Values that exist only in memory (what `${VAR}` resolves to, environment authentication, `-m`)
  never reach the disk.

## Mapping

| New key                                    | 0.28 key                                  | Notes                                                                                                      |
| ------------------------------------------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `general.defaultPermissionMode`            | `tools.approvalMode`                      | `accept_edits` is `auto-edit`, `bypass_permissions` is `yolo`                                              |
| `ui.language`                              | `general.language`                        | `zh-CN` is `zh`                                                                                            |
| `language`                                 | `general.outputLanguage`                  | `auto` means unset                                                                                         |
| `outputStyle`                              | `general.outputStyle`                     |                                                                                                            |
| `statusLine`                               | `ui.statusLine`                           | Only the command changes                                                                                   |
| `allowedHttpHookUrls`                      | `security.allowedHttpHookUrls`            | `[]` keeps the new key: it blocks every URL in the kernel and allows every URL in 0.28                     |
| `security.crossSessionInbound`             | `agents.crossSessionInbound`              | A value other than `refuse` turns `agents.crossSessionMessaging` on; a reset removes its `false`           |
| `agents.overrides.Explore.modelConfig`     | `agents.builtin.exploreModel`             | Only when `model` is the only field                                                                        |
| `context.loadMemoryFromIncludeDirectories` | `context.loadFromIncludeDirectories`      |                                                                                                            |
| `context.fileFiltering.respectBrandIgnore` | `context.fileFiltering.respectQwenIgnore` |                                                                                                            |
| `model.name` as `provider/model`           | `model.name` with `model.baseUrl`         | Also sets `security.auth.selectedType`, as the 0.28 model picker does                                      |
| `model.preferences` keyed `provider/model` | keyed `authType/id#sha256(endpoint)`      | `reasoning.thinking` and `reasoning.enabled` are kept in step; unknown fields stay                         |
| `providers`                                | `modelProviders` with `providerProtocol`  | User file only. See [Providers](#providers)                                                                |
| `providers.<id>.routing`                   | `fastModel`, `compactionModel`            | `utility`, `session_title` and `summary` are `fastModel`, only while equal; `compact` is `compactionModel` |

A model name is matched against the declared providers, never split at its first
slash, because ids such as `openai/gpt-4o` contain one. `selectedType`, then
`model.baseUrl`, choose between providers that declare the same id. An empty
`model.baseUrl` means the entry without an endpoint. A model that
`modelProviders` does not declare keeps its kernel name on disk.

Accounts are a special case:

- A model of the Qwen account is `qwen-subscription/<id>` in the kernel and a bare
  id with `selectedType: qwen-subscription` in 0.28. Choosing one sets the type.
- While that account is selected, a current model of another provider keeps its
  kernel name, because 0.28 would read a bare id as a model of the account.
- While a Qoder account is selected, `selectedType` never changes and names stay
  in the kernel's form. The kernel only offers the account's models under that
  type, and 0.28 does not start with it anyway.

## Providers

One bucket of `modelProviders` becomes one provider per protocol, endpoint and
key. The first is named after the bucket and the others are numbered. A running
process keeps the ids it has shown, because deleting one provider would
otherwise rename another one under the session.

Writing a provider changes its own entries in place, matched by model id. Fields
the kernel does not know stay, and so do entries it skips (`voiceOnly`,
`imageOnly`, `visionOnly`, `realtimeOnly`, `videoOnly`). A new provider gets a
bucket named after its id, plus `providerProtocol`; Responses models are stored
as `openai` with `wireApi: "responses"`.

What stays under `providers` has one of two forms:

- A **supplement** holds only what 0.28 lacks, such as `displayName`, timeouts,
  `anthropic` or thinking levels. It names the protocol and endpoint but has no
  `apiKey`. When several providers share both, it also names their variable in
  `envKey`. It applies while a provider with that route exists. Without this
  split nearly every sign-in would be invisible to 0.28, because each one sets a
  display name.
- A **whole provider** has an `apiKey` and wins over a 0.28 provider with the
  same id. It is used when the result would not read back the same: the Qwen
  account, an endpoint without a key, an Alibaba provider that lists no models,
  or a protocol change of a bucket that also serves other entries.

A whole provider that 0.28 has no counterpart for moves to the 0.28 keys at the
next write. One that differs from its counterpart stays until it is written.

A new key gets a variable named like 0.28's custom providers
(`QWEN_CUSTOM_API_KEY_...`), numbered if the name is taken. An existing variable
is overwritten only if all of this holds:

- It is in the `env` block.
- Neither the shell nor a `.env` sets it. They win over the `env` block, so a new
  value there would have no effect, after a restart either.
- Nothing else in the file refers to it. An entry without `envKey` refers to its
  protocol's default, such as `OPENAI_API_KEY`.

Only variables with that prefix are removed, once nothing in the file uses them.
Clearing the key of a provider also removes its old variable, whatever the name,
if nothing else uses it. 0.28 keeps the entry but needs a new key to use it.

`security.auth` declares a provider only while `modelProviders` has no chat model,
as in 0.28.

Signing in again replaces a provider without naming its routing, so `fastModel`
and `compactionModel` stay while their model does.

## How it works

One table holds both directions, and the read-time migration uses it as well. A
write runs in four steps inside the settings lock:

1. Copy the raw file and add the new keys, giving the view the kernel expects.
2. Run the kernel's edit on that view.
3. Move each new key back under its 0.28 key. The result is read again; if the
   value did not survive, the new key stays.
4. Apply only the differences to the commented document, so comments and
   unknown keys stay in place.

Both kernel write paths go through this: edits of the loaded settings, and
mutations of a settings file source. After an edit the kernel refreshes its
values from the raw file, so that read is adapted too.

The provider manager compares a hash of the provider it read with the one inside
the transaction, so both views resolve keys the same way. The editor behind
edits of the loaded settings can only replace whole arrays, which drops the
comments in them. An edit that changes providers is therefore written to the
document directly, and the kernel then reads the result back.

Startup copies nothing. It only drops new keys that repeat their 0.28 key.

## Limits

- 0.28 identifies a model by protocol, id and endpoint and uses the first entry.
  If two providers share all three, it uses the key of the first, and a model
  chosen from the second keeps its kernel name.
- Such a kernel name contains the provider's number. If an earlier provider of the
  bucket is deleted, a restart renumbers the rest, and the saved name may match
  no provider or another one until a model is chosen again.
- When 0.28 changes the value of a variable that a running new CLI has already
  loaded, the new CLI uses it after a restart.
- The kernel rebuilds its model catalog on a sign-in, a provider edit or a
  restart, so an open `/model` panel does not follow a 0.28 edit by itself.
- An entry of `providers` that names a protocol and endpoint but no key is taken
  for a supplement. If no 0.28 provider matches, the new CLI ignores it without a
  warning, because 0.28 deleting a provider leaves such an entry behind.
- A provider that an earlier version of the new CLI deleted, while its
  `modelProviders` entries remained, shows up again.
- 0.28 does not read `.qwen/settings.local.json`, so it does not see settings
  saved there, including `/output-style`.
- The kernel's status line agent edits `settings.json` as text. Its `statusLine`
  moves to the 0.28 key at the next write if there is no different 0.28 value.
- When a pair already differs, the file does not say which side is newer, so the
  new key is kept.
- 0.28 fails to start while `selectedType` is a Qoder account, which the kernel
  writes on sign-in. Every other value the new CLI writes is valid in 0.28.
- 0.28's `fast` Explore model has no kernel counterpart. It stays in the file and
  the kernel uses its default.

## Acceptance criteria

- Every mapped setting round-trips in the user, project and local files, except
  for the user-only ones above, and a 0.28 edit is picked up on reload.
- The value in memory is right immediately after a write.
- Comments, unknown keys and unmappable values survive.
- The 0.28 reader (`@qwen-code/settings`) reads what the new CLI saved, and
  resolves the models of its providers and their keys.
- Adding, editing or deleting a provider leaves other entries as they were.
- No key that was resolved in memory reaches the disk.
