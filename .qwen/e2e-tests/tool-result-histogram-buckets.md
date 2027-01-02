# Collect large tool result sizes

Attach an OpenTelemetry SDK metric reader with default aggregation, initialize the CLI metrics, and record four injected tool results with the same tool attributes. Supply raw and injected sizes of 100, 25,000, 200,000 and 500,000 characters, and 25, 16,384, 32,768 and 131,072 estimated tokens.

1. Collect the character and token histograms for both phases. Before the change the three larger results share the overflow bucket in each series.
2. With the change, verify that the three larger observations occupy separate finite buckets for each unit. The small observation should remain in a finite bucket.
3. Verify four observations and unchanged sums (725,100 characters, 180,249 estimated tokens) for both raw and injected series.

This probe exercises the recording and SDK aggregation path. A collector or exporter with a custom aggregation view may use different boundaries.
