# Channel setup choices in embedded Web Shell

[English](channel-setup-types.md) | [简体中文](channel-setup-types.zh-CN.md)

## Host configuration

An embedding host may offer a subset of the connection methods available in a
workspace. For example, a product can offer new DingTalk webhook connections
while letting operators manage an existing DingTalk Stream connection.
[Issue #19141](https://github.com/QwenLM/qwen-code/issues/19141)

The optional top-level `WebShellProps.channelSetupTypes` property takes a
`readonly string[]` of channel type IDs. Hosts using `WebShellWithProviders`
can pass `channelSetupTypes={['dingtalk-webhook']}` to offer only that method.
Omitting the property shows all eligible setup choices. Passing `[]` hides
the entire **Available platforms** section.

## Selection and grouping

The Channels page starts with workspace catalog entries that the daemon marks
as manageable and Web Shell supports. It filters these entries by exact type
ID before grouping the surviving methods into platform cards. Platforms are
shown in fixed **Messaging and email**, **Code repositories** and **Webhooks**
sections, hiding empty sections; catalog order is preserved within each
section. `isRepositoryOnlyChannelType(type)` selects Code repositories,
`generic-webhook` selects Webhooks, and all other supported types go to
Messaging and email. The shared taxonomy is described in
[Finding a channel platform](../channel-platform-picker.md).
Unknown IDs are ignored, and one choice is produced per eligible
method even if its ID is repeated. A platform with one surviving method opens its form
directly. A platform with multiple surviving methods opens the method picker.

Configured connections use the existing instance list and the full eligible
catalog for editing. A user with permission to edit a configured connection
can still open its form when the host omits its type from the setup list.
Daemon registration, startup selection and authorization continue to be managed
by the daemon.

## Verification

- With both DingTalk methods available, omit the property and check that the
  DingTalk card offers both methods.
- Pass `['dingtalk-webhook', 'dingtalk-webhook', 'unknown']`. Selecting
  DingTalk should open the webhook form directly. Edit an existing DingTalk
  Stream connection and check that its Stream fields are available.
- Pass `[]` or a list containing only unknown IDs. Check that the setup
  section disappears and existing manageable connections remain accessible.
