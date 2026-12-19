# Workflow retry with conflicting source metadata

1. Start and finish a saved workflow with a source ID and revision. Retry using the same reference. Verify the retry can resume the original journal.
2. Pass the original run ID and a different source revision to the workflow runner. Verify no agent is dispatched and the returned refusal explains the source mismatch.
3. Start a fresh daemon session over a recorded workflow whose snapshot names a source but whose journal lacks the source record. Retry it through the session workflow action. Verify that the action does not register a run.
4. Inspect the refusal across transports. REST returns HTTP 409 with code `workflow_resume_source_conflict` and the original explanation. ACP reports invalid params with the same error kind; the HTTP/WS dispatcher reports `httpStatus: 409`.
