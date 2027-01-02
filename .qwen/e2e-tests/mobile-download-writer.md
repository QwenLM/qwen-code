# Android export lifetime

Use Android API 26 and 36 emulators. From `packages/mobile-shell`, run
`./gradlew testDebugUnitTest connectedDebugAndroidTest`. The bridge and
document provider run in Android, outside the CLI. The device suite checks
release before opening the URI, cancellation, a short injected write timeout
and the final byte count and CRC.

For the additional lifetime checks below, use a real Activity and a test
provider that can pause for over 30 seconds. The stock test pipe closes
after ten seconds. Keep weak references to the original transfer array, the
controller and the page callback owner. Use the production timeout.

1. Begin exports of zero bytes and exactly 16 MiB. Both should be accepted.
   Negative, fractional, nonnumeric and larger sizes must fail before the picker.
2. Pause the test provider after its first read of a 4 MiB transfer. Cancel
   while the page is current. Expect one cancellation and no success reply.
   Destroy the Activity. Check that the old controller, page callbacks and
   full transfer array are collectible with the provider still paused.
3. Repeat without cancelling. Leave the system picker open for over 30 seconds
   before choosing a destination. Only a stalled write should time out.
   Expect one error and no retry slot while the writer is blocked.
4. Resume the provider in each case. Check the full destination size and CRC,
   no second terminal reply, and successful admission of the next transfer.
