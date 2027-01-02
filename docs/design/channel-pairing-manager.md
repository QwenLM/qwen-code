# Channel pairing manager

[English](channel-pairing-manager.md) | [简体中文](channel-pairing-manager.zh-CN.md)

## Problem and scope

Operators must edit a channel to review pairing. Add a direct action to configured cards without changing the editor, card order, logs, backend or global badges.

## Design

`ChannelsManagerPage` passes its authorized workspace and existing `pairing` actions to `ChannelPairingManager`. Use saved private or group pairing policy, ignoring irrelevant scopes on repository-only and private-only platforms and excluding outbound-only methods. Ignore stale pairing values when the host's policy options explicitly exclude pairing. Add localized `channels.pairingManager.*` labels.

Key the dialog by workspace and instance: switching workspaces must unmount even a same-name target because requests can finish late. Show the full path and instance. Mount `ChannelPairingRequests` only inside the open dialog to reuse subject identification, manual refresh, approval, confirmed revocation and read-only static users. Never poll cards or save configuration.

## Acceptance and verification

Test eligibility, lazy reads, approval targets and delayed responses across workspaces in `ChannelPairingManager.test.tsx`. Check desktop and mobile keyboard/touch access, long paths, retry and the original editor route in isolated Web Shell runs. No open design questions.
