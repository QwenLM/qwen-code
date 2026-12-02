# Web Fetch Tool (`web_fetch`)

This document describes the `web_fetch` tool for Qwen Code.

## Description

Use `web_fetch` to retrieve a page and ask a question about it. The CLI normally uses a small, fast model to answer the prompt. For some Markdown responses, it returns the page directly for the calling model to use.

### Arguments

`web_fetch` takes three arguments:

- `url` (string, required): The URL to fetch content from. Must be a fully-formed valid URL starting with `http://` or `https://`.
- `prompt` (string, required): The prompt describing what information you want to extract from the page content.
- `format` (string, optional): Controls only the `Accept` header sent to the server, indicating your content preference. The server decides which content type to return. Defaults to `"auto"` if not specified.
  - `"auto"` (default): Prefers markdown via content negotiation (`Accept: text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1`), then falls back to HTML, plain text, or other content types. **Recommended for most use cases** as it can reduce token usage by up to 80% for servers that support markdown while still working with JSON-only APIs.
  - `"markdown"`: Prefers `Accept: text/markdown, */*;q=0.1`. This requests Markdown without guaranteeing that the tool returns the body verbatim.
  - `"html"`: Prefers `Accept: text/html, */*;q=0.1`. Use when the server requires HTML in the Accept header. HTML responses are converted to readable text.
  - `"text"`: Prefers `Accept: text/plain, */*;q=0.1`. Use when you specifically need plain text content.

## How to use `web_fetch` with Qwen Code

To use `web_fetch` with Qwen Code, provide a URL and a prompt describing what you want to extract from that URL. The tool will ask for confirmation before fetching the URL. Once confirmed, the tool fetches the content and returns it as described under [Content processing](#important-notes).

The tool automatically:

- Converts HTML to text when necessary
- Handles GitHub blob URLs (converting them to raw URLs)
- Upgrades HTTP URLs to HTTPS for security
- Supports content negotiation for markdown (reduces token usage significantly)

Usage:

```
web_fetch(url="https://example.com", prompt="Summarize the main points of this article")
```

With format specification:

```
web_fetch(url="https://example.com", prompt="Get the raw content", format="markdown")
```

## `web_fetch` examples

Summarize a single article:

```
web_fetch(url="https://example.com/news/latest", prompt="Can you summarize the main points of this article?")
```

Extract specific information:

```
web_fetch(url="https://arxiv.org/abs/2401.0001", prompt="What are the key findings and methodology described in this paper?")
```

Analyze GitHub documentation:

```
web_fetch(url="https://github.com/QwenLM/Qwen/blob/main/README.md", prompt="What are the installation steps and main features?")
```

Get markdown content (for servers supporting Markdown for Agents):

```
web_fetch(url="https://developers.cloudflare.com/fundamentals/reference/markdown-for-agents/", prompt="Extract the key information", format="markdown")
```

## Important notes

- **Single URL processing:** `web_fetch` processes one URL at a time. To analyze multiple URLs, make separate calls to the tool.
- **URL format:** The tool automatically upgrades HTTP URLs to HTTPS and converts GitHub blob URLs to raw format for better content access.
- **Content negotiation:** The tool supports "Markdown for Agents" content negotiation. When using `format="auto"` (default), it sends `Accept: text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1`, allowing servers that support markdown to return it directly instead of HTML. The low-priority `*/*` fallback keeps JSON-only APIs and other non-text endpoints fetchable. This can reduce token usage by up to 80%.
- **Content processing:** The CLI returns Markdown verbatim with fetch metadata when the final URL (after rewrites and redirects) matches the [preapproved documentation list](https://github.com/QwenLM/qwen-code/blob/main/packages/core/src/tools/web-fetch-preapproved.ts), the response content type includes `text/markdown`, and the content is at most 100,000 characters and has not been truncated. In that case the tool skips the second model call. The calling model can apply the prompt to the returned document. For other text responses, the tool sends the prompt and the normalized content to the fast model. If that processing fails after a successful fetch, it returns the available text with a warning.
- **Output quality:** The quality of the output will depend on the clarity of the instructions in the prompt.
- **MCP tools:** If an MCP-provided web fetch tool is available (starting with "mcp\_\_"), prefer using that tool as it may have fewer restrictions. See [Fetching pages through an MCP server](#fetching-pages-through-an-mcp-server).

## Fetching pages through an MCP server

When you want a page's text rather than the fast model's answer about it, you can connect an MCP server that fetches pages. For example, [WebRouter](https://github.com/Nimbleway/webrouter) is an open-source MCP server whose `extract` tool returns a page's main content as Markdown, and whose `search` tool searches the web. It runs locally through [`uvx`](https://docs.astral.sh/uv/getting-started/installation/), and both tools work without an API key.

Add it with the CLI:

```bash
qwen mcp add web-router uvx --from "webrouter[mcp]" web-router-mcp
```

Or add it to `settings.json`:

```json
{
  "mcpServers": {
    "web-router": {
      "command": "uvx",
      "args": ["--from", "webrouter[mcp]", "web-router-mcp"]
    }
  }
}
```

Once `/mcp` shows the server as connected, its tools are available to the model alongside `web_fetch`. With no keys, WebRouter uses backends that need none. If its environment or a `.env` file it reads holds a provider key, it can use that provider and bill that key; the [WebRouter MCP server documentation](https://docs.webrouter.net/mcp-server) explains where it looks for keys.

## Markdown for Agents Support

Qwen Code's `web_fetch` tool implements support for [Cloudflare's Markdown for Agents](https://blog.cloudflare.com/markdown-for-agents/) specification. This feature allows websites to serve markdown content directly to AI agents, significantly reducing token usage compared to parsing HTML.

### How it works

1. The `format` parameter controls **only** the `Accept` header sent to the server (it does not affect the output format):
   - `format="auto"`: sends `Accept: text/markdown, text/html;q=0.9, text/plain;q=0.8, */*;q=0.1`
   - `format="markdown"`: sends `Accept: text/markdown, */*;q=0.1`
   - `format="html"`: sends `Accept: text/html, */*;q=0.1`
   - `format="text"`: sends `Accept: text/plain, */*;q=0.1`
2. If the server supports markdown, it returns `Content-Type: text/markdown`
3. The tool uses markdown or plain text content directly without conversion
4. If the server returns HTML, it converts to readable text format for LLM processing; markdown, plain text, and fallback content types such as JSON are used as-is
5. The CLI either returns eligible Markdown directly or processes the text as described under [Content processing](#important-notes).

### Benefits

- **Token efficiency:** Markdown content typically uses 80% fewer tokens than equivalent HTML
- **Better structure:** Markdown preserves semantic structure (headings, lists, etc.)
- **Backward compatible:** Works with all websites, enhanced experience for supporting servers

### Example servers supporting markdown

- Cloudflare Developer Documentation
- Cloudflare Blog
- Any website using Cloudflare's "Markdown for Agents" feature
