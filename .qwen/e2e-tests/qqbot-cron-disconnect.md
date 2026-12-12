# QQ cron shutdown during a delivery retry

Use a disposable QQ adapter with controllable timers and an outbound transport that reports a rate limit on its first send. Submit one scheduled output chunk and let its flush attempt run. Shut down the adapter before the retry delay expires.

Check that the discard log counts one buffered cron message, that advancing the clock past the retry delay causes no second send, and that an ordinary unsent buffer is still cleared on shutdown. The adapter regression exercises this path with a simulated transport.
