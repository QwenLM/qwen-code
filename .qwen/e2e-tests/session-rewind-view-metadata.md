# Rewind metadata and transcript replay

Use a daemon session with at least two turns. Subscribe to session events and keep the raw event available to both the session-view reducer and the transcript consumer. Rewind to a checkpoint whose surviving prefix contains a message.

1. When a `session_rewound` event arrives, reduce it into session view state before passing that same event to the transcript consumer.
2. Check that `rewindCount` advances by one and `lastRewind` contains the prompt identity, file changes, and originator. On the baseline, `lastRewind.replay` also references the event's prefix. With the fix, the summary omits `replay`.
3. Check that the raw event still carries the prefix. The transcript consumer should restore the surviving message when it handles that event.
4. For the compatibility control, replay a recorded rewind event with the optional prefix omitted. Verify the same metadata and count update.

The SDK regression tests exercise the reducer with both event shapes and verify the raw prefix survives reduction. The transcript suite separately covers applying inline rewind replay. These checks do not measure heap usage or drive a live daemon.
