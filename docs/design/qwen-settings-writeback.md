# Settings write-back for the new CLI

[English](qwen-settings-writeback.md) | [简体中文](qwen-settings-writeback.zh-CN.md)

Status: implemented by the PR that adds this document, except `providers`, which
a second PR covers.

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
- When a file has both keys with the same value, the new key is dropped at
  startup (user file) or at the next write. When they differ, the new key stays
  until that setting is written.
- Project and local files follow the same rules, with one exception. Permission
  mode, HTTP hook URLs and cross-session inbound migrate only from the user
  file, so in the other files they keep the new key: under the 0.28 key the new
  CLI could not read its own setting back.
- Values that exist only in memory (`${VAR}`, environment authentication, `-m`)
  never reach the disk.

## Mapping

| New key                                    | 0.28 key                                  | Notes                                                                                            |
| ------------------------------------------ | ----------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `general.defaultPermissionMode`            | `tools.approvalMode`                      | `accept_edits` is `auto-edit`, `bypass_permissions` is `yolo`                                    |
| `ui.language`                              | `general.language`                        | `zh-CN` is `zh`                                                                                  |
| `language`                                 | `general.outputLanguage`                  | `auto` means unset                                                                               |
| `outputStyle`                              | `general.outputStyle`                     |                                                                                                  |
| `statusLine`                               | `ui.statusLine`                           | Only the command changes                                                                         |
| `allowedHttpHookUrls`                      | `security.allowedHttpHookUrls`            | `[]` keeps the new key: it blocks every URL in the kernel and allows every URL in 0.28           |
| `security.crossSessionInbound`             | `agents.crossSessionInbound`              | A value other than `refuse` turns `agents.crossSessionMessaging` on; a reset removes its `false` |
| `agents.overrides.Explore.modelConfig`     | `agents.builtin.exploreModel`             | Only when `model` is the only field                                                              |
| `context.loadMemoryFromIncludeDirectories` | `context.loadFromIncludeDirectories`      |                                                                                                  |
| `context.fileFiltering.respectBrandIgnore` | `context.fileFiltering.respectQwenIgnore` |                                                                                                  |
| `model.name` as `provider/model`           | `model.name` with `model.baseUrl`         | Also sets `security.auth.selectedType`, as the 0.28 model picker does                            |
| `model.preferences` keyed `provider/model` | keyed `authType/id#sha256(endpoint)`      | `reasoning.thinking` and `reasoning.enabled` are kept in step; unknown fields stay               |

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

At startup only `providers` and model routing are still copied to disk. Without
them, adding one provider would hide every entry of `modelProviders`.

## Limits

- `providers` is one-way until the second PR. A model whose provider exists only
  there cannot be used by 0.28.
- 0.28 does not read `.qwen/settings.local.json`, so it does not see settings
  saved there, including `/output-style`.
- The kernel's status line agent edits `settings.json` as text. Its `statusLine`
  moves to the 0.28 key at the next write if there is no different 0.28 value.
- When a pair already differs, the file does not say which side is newer, so the
  new key is kept.

- 0.28 fails to start while `selectedType` is a Qoder account, which the kernel
  writes on sign-in.
- 0.28's `fast` Explore model has no kernel counterpart. It stays in the file and
  the kernel uses its default.

## Acceptance criteria

- Every mapped setting round-trips in the user, project and local files, and a
  0.28 edit is picked up on reload.
- The value in memory is right immediately after a write.
- Comments, unknown keys and unmappable values survive.
- The 0.28 reader (`@qwen-code/settings`) reads what the new CLI saved.
