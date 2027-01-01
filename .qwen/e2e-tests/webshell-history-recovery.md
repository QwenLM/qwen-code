# Web Shell history recovery

Use an existing session with synthetic messages and a local mock daemon. Run the same cases on the base and change.

1. Return a populated replay from `/load` and hold `/turn-index`. The recent messages should be visible when the index request starts and remain readable while it is pending.
2. Return a partial `/load` response with an empty replay, no history anchor, and more persisted history. Repeat with a replay containing only a truncation marker. Hold the latest transcript-page request and confirm the turn index has not started. Return HTTP 422. The message area should offer Retry and the turn index should load. Clicking Retry should fetch the same latest page and display its messages.
3. Return a populated replay with older history. Scroll to the start and fail the older-page request once with HTTP 504. Recent messages should remain displayed, with an inline error and Retry. Waiting at the start should not send a second request. Clicking Retry should fetch the same page and insert the older messages once.
4. Switch sessions while a former session's history request is pending. Deliver its response after the new session opens. The new session should keep its own messages and history status.
5. In an open session with turn navigation, simulate another client deleting a message. Hold the resulting transcript reload and return the refreshed turn index. The navigation should return while the transcript reload is still pending.
