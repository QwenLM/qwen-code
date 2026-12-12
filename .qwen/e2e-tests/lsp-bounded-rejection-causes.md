# LSP failure detail under the aggregate size limit

Query document and workspace diagnostics against multiple servers. Make each
server reject the request with a long message ending in a short identifiable
cause, such as `EPIPE-7`. Repeat with failed handles that already have recorded
startup errors ending in distinct causes such as `ENOENT-7`.

Check that both queries report a tool error, that the detail remains within
1,000 characters, and that each server label is accompanied by its cause suffix
when its share allows. Also exercise a single server with a short cause and
verify that its full message is preserved.
