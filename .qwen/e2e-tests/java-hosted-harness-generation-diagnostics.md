# Generation mismatch diagnostics on the Java Hosted Harness client

Create a session with one client and save the returned session reference. Restart the Harness and negotiate capabilities on a new client. Call `getStatus` on the new client using the saved reference.

Expect a `HostedHarnessGenerationException`. Its expected boot ID belongs to the new client. Its actual boot ID belongs to the supplied reference. As a control, return a mismatched boot ID in an HTTP response: the expected boot ID still belongs to the calling client and the actual boot ID comes from that response.

The SDK regression exercises both boundaries with a local HTTP fixture and two capability negotiations.
