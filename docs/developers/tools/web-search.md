# Web Search

Qwen Code provides web search two ways:

1. **Built-in `web_search` tool** — backed by the DashScope Responses API server-side search or, for Qwen Subscription sessions, the Qwen MCP search service. Enabled after Plus/Pro subscription sign-in and on by default at startup for supported ModelStudio and OpenAI-compatible DashScope configurations; no extra provider or MCP setup.
2. **MCP (Model Context Protocol) integrations** — connect any external search service (Tavily, GLM, and others). Use this when your provider cannot back the built-in tool.

## Built-in `web_search`

For DashScope, the built-in tool issues a self-contained search request to a small auxiliary model with server-side `web_search` (and `web_extractor`) tools, and returns the narrated findings plus source URLs. With [Qwen Account with Subscription](../../users/configuration/auth.md), it uses the Qwen MCP search service and your current login credentials. No separate search API key, auxiliary model, or `mcpServers` configuration is needed. `webExtractor` applies only to DashScope search.

### When it turns on by itself

If you configured nothing under `tools.webSearch`, the tool registers whenever the model you are running can back the search request with the same credentials:

| How you signed in                                                                                                               | Built-in search                                 |
| ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| [Qwen Account with Subscription](https://chat.qwen.ai/?memberPlan=qwen_code&entry=qwen_code&paywallScene=cli) — **Plus or Pro** | on                                              |
| Alibaba ModelStudio → **Standard API Key**                                                                                      | on                                              |
| Alibaba ModelStudio → **Token Plan**                                                                                            | on                                              |
| Alibaba ModelStudio → **Coding Plan**                                                                                           | off — its endpoint is not verified for this API |
| QwenCloud → **Standard API Key**                                                                                                | on                                              |
| QwenCloud → **Token Plan**                                                                                                      | on                                              |
| An OpenAI-compatible `modelProviders` or Custom Provider entry on a recognized DashScope Responses host, with a direct key      | on                                              |
| Third-party providers (OpenRouter, DeepSeek, ModelScope, …), custom endpoints on other hosts, local models                      | off                                             |

DashScope searches bill the same key as your main model; subscription searches reuse your Qwen login credentials. Permission handling follows the active approval mode and rules; in `default` approval mode the first search asks for confirmation. When your provider cannot back the tool, it simply does not appear at startup — no startup warning.

To turn it off:

```json
{ "tools": { "webSearch": { "enabled": false } } }
```

or `ENABLE_WEB_SEARCH=false`. Bare mode and safe mode always disable it.

### Configuring it explicitly

This section configures DashScope search. Subscription search reuses your membership credentials and needs no additional setup. Explicit search settings still take precedence over automatic subscription search.

Point the tool at a ModelStudio Standard/Token Plan or another verified DashScope Responses entry. This is useful when your main model runs on another provider and you also hold a separate supported DashScope key. Coding Plan hosts are excluded from automatic activation because the Responses search tools are not verified there. You can opt in explicitly with `tools.webSearch.model`; if the endpoint does not serve them, the first search fails loudly. Use an MCP search provider if you do not want to rely on that unverified path.

```json
{
  "modelProviders": {
    "openai": [
      {
        "id": "qwen3.8-flash",
        "envKey": "DASHSCOPE_API_KEY",
        "baseUrl": "https://dashscope.aliyuncs.com/compatible-mode/v1"
      }
    ]
  },
  "tools": {
    "webSearch": {
      "enabled": true,
      "model": "qwen3.8-flash"
    }
  }
}
```

| Setting                         | Env override                 | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.webSearch.enabled`       | `ENABLE_WEB_SEARCH`          | Set `false` to turn the tool off. Implicit startup activation requires leaving `enabled`, `model`, and the env-only backend unset. Setting `true` permits automatic derivation only when the env-only backend is also unset; otherwise a `model` is required.                                                                                                                                                                                                                                                                                                                          |
| `tools.webSearch.model`         | `WEB_SEARCH_MODEL`           | Search model selector for the explicit path (`modelId` or `authType:modelId`). With `WEB_SEARCH_BASE_URL` it is the plain model id for that endpoint; otherwise it must match a declared DashScope-compatible `modelProviders` entry. The automatic path uses `qwen3.8-flash`.                                                                                                                                                                                                                                                                                                         |
| `tools.webSearch.webExtractor`  | `WEB_SEARCH_EXTRACTOR`       | Let the search agent open result pages for better-grounded answers (default `true`; billed separately by DashScope).                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `tools.webSearch.timeoutMs`     | `WEB_SEARCH_TIMEOUT_MS`      | Total time budget for one search, in milliseconds (default `120000`, max `600000`; other values fall back to the default). A search that runs out of time returns what arrived as a partial result once at least one search call has completed; if the budget expires before the first search call finishes, the tool reports a timeout error instead, because narration with no executed search is not auditable evidence. A per-tool execution cap (`QWEN_CODE_TOOL_EXECUTION_TIMEOUT_MS`) below this budget fires first and discards the partial result; keep it above `timeoutMs`. |
| `tools.webSearch.allowedHosts`  | `WEB_SEARCH_ALLOWED_HOSTS`   | Extra host suffixes trusted for a search backend you configured explicitly — an exact host, or any subdomain of a listed suffix (comma-separated in the env var). Empty by default, so behaviour is unchanged unless set. Only the `WEB_SEARCH_BASE_URL` backend and the `modelProviders` path consult it; automatic derivation never does, so a custom host is used only where your own configuration names it. The configured host receives the API key. Entries are trimmed and lower-cased, and entries without a dot are ignored.                                                 |
| `tools.webSearch.maxPerSession` | `WEB_SEARCH_MAX_PER_SESSION` | Maximum `web_search` calls in one session (default `200`, max `10000`; other values fall back to the default). The count is shared with subagents and resets when the session changes (`/clear`, `/resume`, branching). Once it is reached, further searches are skipped and the model is told to continue with what it has gathered.                                                                                                                                                                                                                                                  |

### Env-only configuration (no settings.json)

For environments where you cannot write a settings file (locked-down containers, CI
with env injection only), the tool can be configured entirely through environment
variables — no `modelProviders` entry needed:

```bash
export ENABLE_WEB_SEARCH=true
export WEB_SEARCH_MODEL=qwen3.8-flash
export WEB_SEARCH_BASE_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
export WEB_SEARCH_ALLOWED_HOSTS=llm-gw.example.com   # only for a gateway host
export DASHSCOPE_API_KEY=sk-...        # or set WEB_SEARCH_API_KEY instead
```

`WEB_SEARCH_BASE_URL` mirrors a `modelProviders` entry's `baseUrl` and must be a
DashScope-compatible endpoint; when it is set, it takes precedence over
`modelProviders` resolution and `WEB_SEARCH_MODEL` is used as the plain DashScope
model id. The API key is read from `WEB_SEARCH_API_KEY` if set, otherwise from
`DASHSCOPE_API_KEY`. If the endpoint is a gateway on your own domain, list that
host in `WEB_SEARCH_ALLOWED_HOSTS` (or `tools.webSearch.allowedHosts`) — the
built-in list is otherwise the only thing the check accepts. Misconfiguration
still surfaces as a startup notice.

Notes:

- For explicit DashScope search, the selector must resolve to a DashScope-compatible `modelProviders` entry carrying a direct API key via `envKey`. Your main model can be any provider. The legacy free Qwen OAuth provider cannot back this path; Qwen Subscription search uses the separate MCP service described above.
- Search registration is re-evaluated after successful authentication changes. Signing in to Qwen Subscription enables search in the current session without restarting. Explicit disabling, bare/safe mode, and tool permission rules still apply.
- Automatic host detection intentionally accepts only known DashScope regional hosts, Model Studio and QwenCloud MaaS hosts (including their `token-plan.` subscription subdomains), and internal Alibaba hosts. Generic `*.alicloudapi.com` gateways, `DASHSCOPE_PROXY_BASE_URL` and any host you only added to `allowedHosts` are excluded from that automatic path, because it runs without your involvement and would otherwise hand your main provider's key to a host nobody declared. For a gateway you do declare, list it in `tools.webSearch.allowedHosts` and point `WEB_SEARCH_BASE_URL` (or a `modelProviders` entry) at it.
- If enabled explicitly but misconfigured, the tool stays off and a startup notice explains which condition failed. Automatic activation never emits a notice.
- DashScope searches bill your DashScope key (`usage.x_tools` counts). Auto approval mode (the default in interactive sessions) lets the classifier approve searches without prompting; in `default` approval mode the tool asks (a one-shot run, which starts in this mode, declines the call unless a rule such as `WebSearch` allows it), and approving with "always allow" persists a standard `WebSearch` permission rule, like other tools.
- There is no client-side model allowlist; a model the Responses endpoint does not serve fails loudly on first use.
- A search that exceeds its time budget returns what arrived as a partial result once at least one search call has completed; if the budget expires before the first search call finishes, the tool reports a timeout error instead, because narration with no executed search is not auditable evidence. When a search call did complete but the narrated answer never arrived, the result carries at most 6,000 characters of the page text the agent had read, labeled as raw page content.
- The per-session cap counts `web_search` tool calls, not the searches one call runs internally, and a call that fails still counts because the request was sent. A skipped call is not an error: it tells the model the budget is used and to ask you to raise `tools.webSearch.maxPerSession` if more searches are genuinely needed.

## MCP alternatives

If your provider cannot back the built-in tool, web search is available by connecting an external MCP server — see the services below.

## ⚠️ Historical Breaking Change: original built-in `web_search` removed

> **Affected versions:** `V0.0.7+` through the last release with the original multi-provider built-in web search.

The original built-in `web_search` tool (Tavily/Google/GLM/DashScope multi-provider) and its configuration were **removed**. The built-in tool documented above is a different implementation with different configuration. If you were using any of the following, migrate either to the new built-in tool (DashScope) or to MCP:

| Removed                                                                | What to do                                                      |
| ---------------------------------------------------------------------- | --------------------------------------------------------------- |
| `webSearch` block in `settings.json`                                   | Configure an MCP server in `mcpServers` instead (see below)     |
| `advanced.tavilyApiKey` in `settings.json`                             | Use the [Tavily MCP server](#tavily-websearch)                  |
| `TAVILY_API_KEY` environment variable                                  | Use the [Tavily MCP server](#tavily-websearch)                  |
| `DASHSCOPE_API_KEY` for web search                                     | Use the [built-in `web_search` tool](#built-in-web_search)      |
| `GLM_API_KEY` for web search                                           | Use the [GLM WebSearch Prime MCP](#glm-websearch-prime-zhipuai) |
| `--tavily-api-key` / `--glm-api-key` / `--dashscope-api-key` CLI flags | Configure via `mcpServers` in `settings.json`                   |

### Migration Examples

**Before (Tavily via built-in tool):**

```json
{
  "webSearch": {
    "provider": [{ "type": "tavily", "apiKey": "tvly-xxx" }],
    "default": "tavily"
  }
}
```

**After (Tavily via MCP):**

```json
{
  "mcpServers": {
    "tavily": {
      "httpUrl": "https://mcp.tavily.com/mcp/?tavilyApiKey=tvly-xxx"
    }
  }
}
```

---

**Before (DashScope via built-in tool):**

```json
{
  "webSearch": {
    "provider": [{ "type": "dashscope", "apiKey": "sk-xxx" }],
    "default": "dashscope"
  }
}
```

**After (Alibaba Cloud Bailian WebSearch via MCP):**

```json
{
  "mcpServers": {
    "WebSearch": {
      "httpUrl": "https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp",
      "headers": {
        "Authorization": "Bearer sk-xxx"
      }
    }
  }
}
```

---

## Supported MCP Web Search Services

### Alibaba Cloud Bailian WebSearch

The official web search MCP service provided by Alibaba Cloud Bailian platform, powered by DashScope. If you have a DashScope key, prefer the built-in `web_search` tool above — it uses a stronger search path than this MCP service.

- **MCP Marketplace:** https://bailian.console.aliyun.com/cn-beijing?tab=mcp#/mcp-market/detail/WebSearch
- **Cost:** Paid (billed via Alibaba Cloud DashScope)
- **Get API Key:** https://help.aliyun.com/zh/model-studio/get-api-key
- **Best for:** Chinese-language queries, access to Chinese web content, integration with the Alibaba Cloud ecosystem

#### Setup

**Method 1: CLI command**

```bash
qwen mcp add WebSearch \
  -t http \
  "https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp" \
  -H "Authorization: Bearer ${DASHSCOPE_API_KEY}"
```

**Method 2: `settings.json`**

```json
{
  "mcpServers": {
    "WebSearch": {
      "httpUrl": "https://dashscope.aliyuncs.com/api/v1/mcps/WebSearch/mcp",
      "headers": {
        "Authorization": "Bearer ${DASHSCOPE_API_KEY}"
      }
    }
  }
}
```

Replace `${DASHSCOPE_API_KEY}` with your actual API key, or set it as an environment variable so Qwen Code picks it up automatically.

---

### Tavily WebSearch

A production-ready MCP server providing real-time web search, extract, map, and crawl capabilities.

- **Repository:** https://github.com/tavily-ai/tavily-mcp
- **Cost:** Paid (free tier available)
- **Get API Key:** https://app.tavily.com/home
- **Best for:** General-purpose web search with high-quality AI-generated answers

#### Available Tools

- `tavily_search` — Real-time web search
- `tavily_extract` — Intelligent data extraction from web pages
- `tavily_map` — Create a structured map of a website
- `tavily_crawl` — Systematically explore websites

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add tavily \
  -t http \
  "https://mcp.tavily.com/mcp/?tavilyApiKey=${TAVILY_API_KEY}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "tavily": {
      "httpUrl": "https://mcp.tavily.com/mcp/?tavilyApiKey=${TAVILY_API_KEY}"
    }
  }
}
```

Replace `${TAVILY_API_KEY}` with your actual API key, or set it as an environment variable.

**Method 3: `settings.json` (Local NPX)**

```json
{
  "mcpServers": {
    "tavily-mcp": {
      "command": "npx",
      "args": ["-y", "tavily-mcp@latest"],
      "env": {
        "TAVILY_API_KEY": "your-api-key-here"
      }
    }
  }
}
```

---

### GLM WebSearch Prime (ZhipuAI)

The official web search Remote MCP service provided by ZhipuAI (智谱AI), designed for GLM Coding Plan users. Provides real-time web search including news, stock prices, weather, and more.

- **Documentation:** https://docs.bigmodel.cn/cn/coding-plan/mcp/search-mcp-server
- **Cost:** Included in GLM Coding Plan subscription (Lite: 100 calls/month, Pro: 1,000/month, Max: 4,000/month)
- **Get API Key:** https://open.bigmodel.cn/apikey/platform
- **Best for:** Chinese-language queries, real-time information retrieval

#### Available Tools

- `webSearchPrime` — Web search returning page title, URL, summary, site name, and favicon

#### Setup

**Method 1: CLI command**

```bash
qwen mcp add web-search-prime \
  -t http \
  "https://open.bigmodel.cn/api/mcp/web_search_prime/mcp" \
  -H "Authorization: Bearer ${GLM_API_KEY}"
```

**Method 2: `settings.json`**

```json
{
  "mcpServers": {
    "web-search-prime": {
      "httpUrl": "https://open.bigmodel.cn/api/mcp/web_search_prime/mcp",
      "headers": {
        "Authorization": "Bearer ${GLM_API_KEY}"
      }
    }
  }
}
```

Replace `${GLM_API_KEY}` with your actual ZhipuAI API key, or set it as an environment variable.

---

### Firecrawl

The official hosted MCP server from Firecrawl, providing web search, page scraping, website crawling and mapping, browser interaction, and file parsing. Search results can include each page's content as Markdown, so the model can read its sources without a separate fetch step. The hosted server works without an API key for search, scrape, and parse. Search queries, the URLs you ask it to read, and any files you parse are sent to Firecrawl.

- **Documentation:** https://docs.firecrawl.dev/mcp-server
- **Cost:** No API key needed for search, scrape, and parse (daily limit per IP); paid plans for higher limits
- **Get API Key:** https://www.firecrawl.dev/app/api-keys
- **Best for:** Web search where the model also needs to read the pages it finds, and trying MCP web search without an API key

#### Available Tools

- `firecrawl_search` — Web search, optionally returning each result's page content as Markdown
- `firecrawl_scrape` — Get a single page as clean Markdown
- `firecrawl_parse` — Convert a local file (PDF, Word, spreadsheet, and more) to Markdown

With an API key, the server also offers tools to map and crawl websites, interact with pages (click, type, navigate), and search developer sources like GitHub issues and docs.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add firecrawl \
  -t http \
  "https://mcp.firecrawl.dev/v2/mcp" \
  -H "Authorization: Bearer ${FIRECRAWL_API_KEY}"
```

To try it without a key, leave out the `-H` line. You get `firecrawl_search`, `firecrawl_scrape`, and `firecrawl_parse` within a daily per-IP limit.

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "firecrawl": {
      "httpUrl": "https://mcp.firecrawl.dev/v2/mcp",
      "headers": {
        "Authorization": "Bearer ${FIRECRAWL_API_KEY}"
      }
    }
  }
}
```

Replace `${FIRECRAWL_API_KEY}` with your actual API key, or set it as an environment variable. If the key is empty, the server still connects but only offers the three keyless tools.

**Method 3: `settings.json` (Local NPX)**

```json
{
  "mcpServers": {
    "firecrawl-mcp": {
      "command": "npx",
      "args": ["-y", "firecrawl-mcp@latest"],
      "env": {
        "FIRECRAWL_API_KEY": "your-api-key-here"
      }
    }
  }
}
```

---

### SerpApi

The official hosted MCP server by SerpApi, providing real-time structured search results from Google, Bing, Baidu and other search engines, as well as page extraction, website mapping and crawling. Search queries, their parameters and the URLs you ask it to read are sent to SerpApi.

- **Documentation:** https://serpapi.com/integrations/mcp
- **Cost:** Paid (free plan available)
- **Get API Key:** https://serpapi.com/manage-api-key
- **Best for:** Structured results from a broad choice of search engines, and web page extraction

#### Available Tools

- `search` — Web search, optionally returning results as Markdown
- `extract` — Extract a single web page, map a website's URLs, or crawl and extract multiple pages

#### Setup

**Method 1: CLI command**

```bash
qwen mcp add serpapi \
  -t http \
  "https://mcp.serpapi.com/mcp" \
  -H "Authorization: Bearer ${SERPAPI_API_KEY}"
```

**Method 2: `settings.json`**

```json
{
  "mcpServers": {
    "serpapi": {
      "httpUrl": "https://mcp.serpapi.com/mcp",
      "headers": {
        "Authorization": "Bearer ${SERPAPI_API_KEY}"
      }
    }
  }
}
```

Replace `${SERPAPI_API_KEY}` with your actual API key, or set it as an environment variable. Without a valid API key, the server still connects and lists its tools, but `search` and `extract` return an error.

---

### looot

A hosted MCP server from looot with web search, Google SERP results, news search and web page reading. Search queries and the URLs you ask it to read are sent to looot.

- **Documentation:** https://docs.looot.ai
- **Cost:** Paid (prepaid balance, no free tier)
- **Get API Key:** https://looot.ai
- **Best for:** Web search, Google SERP and news results, and reading a page as text

#### Available Tools

- `web_search` — Web search
- `google_search_results` — Google SERP results
- `news_search` — News search
- `read_web_page` — Read a single page as text

The server also exposes company and email lookups.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add looot \
  -t http \
  "https://api.looot.ai/mcp" \
  -H "Authorization: Bearer ${LOOOT_API_KEY}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "looot": {
      "httpUrl": "https://api.looot.ai/mcp",
      "headers": {
        "Authorization": "Bearer ${LOOOT_API_KEY}"
      }
    }
  }
}
```

Replace `${LOOOT_API_KEY}` with your actual API key, or set it as an environment variable.

---

### You.com

You.com's hosted MCP server. The free profile (`?profile=free`) works without an API key or account and exposes web search and agent/MCP discovery. Search queries are sent to You.com. With an API key, the URLs you ask it to read are also sent to You.com.

- **Documentation:** https://you.com/docs/agents/mcp-server
- **Cost:** Free profile: 100 searches a day per IP, no API key. An API key gives higher, per-account limits and adds the `you-contents` tool
- **Get API Key:** Not needed for the free profile. For the keyed server: https://you.com/platform
- **Best for:** Trying MCP web search with no setup on providers that cannot back the built-in tool (OpenRouter, DeepSeek, local models)

#### Available Tools

- `you-search`: Web search returning ranked results with URLs and snippets
- `you-discover`: Finds AI agents, MCP servers, and skills (search only, it never installs anything)

With an API key, the server (`https://api.you.com/mcp`, no profile) also offers `you-contents` for reading page content, and `you-balance` for checking your account balance.

#### Setup

**Method 1: CLI command (Remote MCP, no key)**

```bash
qwen mcp add you -t http "https://api.you.com/mcp?profile=free"
```

**Method 2: `settings.json` (Remote MCP, no key)**

```json
{
  "mcpServers": {
    "you": {
      "httpUrl": "https://api.you.com/mcp?profile=free"
    }
  }
}
```

**Method 3: `settings.json` (Remote MCP, with key)**

```json
{
  "mcpServers": {
    "you": {
      "httpUrl": "https://api.you.com/mcp",
      "headers": {
        "Authorization": "Bearer ${YDC_API_KEY}"
      }
    }
  }
}
```

Replace `${YDC_API_KEY}` with your actual You.com API key, or set it as an environment variable.

---

### SpecStream

A hosted MCP server from SpecStream with web search, page reading and multi-step research. Search queries, the URLs you ask it to read and research questions are sent to SpecStream.

- **Documentation:** https://specstream.ai/docs/mcp
- **Cost:** Paid (pay per call from a prepaid balance; new accounts get $10 of credit)
- **Get API Key:** https://specstream.ai/workspace (Agents & API)
- **Best for:** Web search with a source URL and published date per result, and reading pages or PDFs as Markdown

#### Available Tools

- `search_web` — Web search
- `read_pages` — Read up to 20 pages or documents as Markdown or text
- `research_price`, `start_research`, `get_research` — Price, start and read a multi-step research report

The server also exposes tools for the lists and monitors saved in a SpecStream account.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add specstream \
  -t http \
  "https://api.specstream.ai/mcp" \
  -H "Authorization: Bearer ${SPECSTREAM_API_KEY}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "specstream": {
      "httpUrl": "https://api.specstream.ai/mcp",
      "headers": {
        "Authorization": "Bearer ${SPECSTREAM_API_KEY}"
      }
    }
  }
}
```

Replace `${SPECSTREAM_API_KEY}` with your actual API key, or set it as an environment variable.

---

### SearchApi

SearchApi's hosted MCP server, with real-time search results as structured JSON from Google (web, Maps, Shopping, Flights, Hotels, News, Scholar, Trends), Amazon, YouTube, Reddit, GitHub and other sites. Search queries and their parameters are sent to SearchApi.

- **Documentation:** https://www.searchapi.io/integrations/mcp
- **Cost:** Paid (new accounts get 100 free requests)
- **Get API Key:** https://www.searchapi.io/mcp_integrations (after signing up at https://www.searchapi.io, create an integration and copy its MCP token; the regular SearchApi API key is not accepted here)
- **Best for:** Structured results from Google verticals and site-specific searches (shopping, travel, video, forums, code), with the set of tools chosen per integration

#### Available Tools

Tools come in bundles that you pick when you create the integration, so the tools the server lists depend on that choice. Bundles include:

- Web Search — Google and Seznam web search, and resolving Google's redirect links
- News Search — Google News, DuckDuckGo News, Naver News and Baidu News
- Google Maps, Google Travel, Google Shopping, Google Scholar and Google Trends — the matching Google services
- YouTube, Reddit, GitHub, Hacker News and Wikipedia — search, plus video transcripts, posts and comments, repositories and articles
- Amazon, Walmart, eBay and other shopping sites — product search and details

The documentation page lists every bundle and tool.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add searchapi \
  -t http \
  "https://www.searchapi.io/mcp" \
  -H "X-MCP-Token: ${SEARCHAPI_MCP_TOKEN}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "searchapi": {
      "httpUrl": "https://www.searchapi.io/mcp",
      "headers": {
        "X-MCP-Token": "${SEARCHAPI_MCP_TOKEN}"
      }
    }
  }
}
```

Replace `${SEARCHAPI_MCP_TOKEN}` with your integration's MCP token, or set it as an environment variable. The token goes in the `X-MCP-Token` header, not in `Authorization`, which SearchApi reserves for OAuth.

---

### Sofya

A hosted MCP server from Sofya with web search, page reading, question answering over a page and multi-step research. Search results come from Sofya's own index. Search queries, the URLs you ask it to read and research questions are sent to Sofya.

- **Documentation:** https://sofya.co/docs
- **Cost:** Paid (prepaid credits, charged per call)
- **Get API Key:** https://sofya.co/dashboard
- **Best for:** Web search with domain and date filters, and reading pages or documents (PDF, Word, spreadsheets) as Markdown

#### Available Tools

- `search`: Web or news search, optionally returning each result's page text
- `fetch`: Read pages or documents as Markdown
- `extract`: Get one specific answer from a page
- `research`: Multi-step research returning a report with citations

The server also exposes `get_balance` and `buy_credits` for the account's credits.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add sofya \
  -t http \
  "https://mcp.sofya.co/mcp" \
  -H "Authorization: Bearer ${SOFYA_API_KEY}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "sofya": {
      "httpUrl": "https://mcp.sofya.co/mcp",
      "headers": {
        "Authorization": "Bearer ${SOFYA_API_KEY}"
      }
    }
  }
}
```

Replace `${SOFYA_API_KEY}` with your actual API key, or set it as an environment variable.

---

### TinyFish

TinyFish's hosted MCP server, with web search, page reading as Markdown, HTML or JSON, and a web agent that carries out a task on a website in a real browser. Search queries, the URLs you ask it to read and the tasks you give the web agent are sent to TinyFish.

- **Documentation:** https://docs.tinyfish.ai/mcp-integration
- **Cost:** See https://www.tinyfish.ai/pricing
- **Get API Key:** https://agent.tinyfish.ai/api-keys
- **Best for:** Searching and then reading the result pages with one server, including pages that only render their text with JavaScript, and site tasks that need clicks or forms

#### Available Tools

- `search` — Web search with ranked results (title, URL, snippet), with optional location, language, domain and date filters
- `fetch_content` — Read up to 10 URLs at once as Markdown, HTML or JSON
- `run_web_automation` — Carry out a goal on a website in a real browser (navigating, clicking, filling forms) and return the result

The server also exposes tools for research reports, datasets, page monitors and browser sessions in a TinyFish account.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add tinyfish \
  -t http \
  "https://agent.tinyfish.ai/mcp" \
  -H "X-API-Key: ${TINYFISH_API_KEY}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "tinyfish": {
      "httpUrl": "https://agent.tinyfish.ai/mcp",
      "headers": {
        "X-API-Key": "${TINYFISH_API_KEY}"
      }
    }
  }
}
```

Replace `${TINYFISH_API_KEY}` with your TinyFish API key, or set it as an environment variable. The key goes in the `X-API-Key` header.

---

### Parallel

A hosted MCP server from Parallel with web search, page reading, research, evidence-backed decisions, image search and vertical search. Search objectives and queries, the URLs you ask it to read, and research, decision, image or vertical-search inputs are sent to Parallel. See Parallel's [Privacy Policy](https://parallel.ai/privacy-policy) and [Terms of Service](https://parallel.ai/terms-of-service) for data handling details.

- **Documentation:** https://docs.parallel.ai/integrations/mcp
- **Cost:** Free without an API key at lower rate limits; an API key adds `web_research` and higher limits (see [Parallel pricing](https://parallel.ai/pricing))
- **Get API Key:** https://platform.parallel.ai
- **Best for:** Web search and page reading without an API key, with optional research and higher limits for authenticated users

#### Available Tools

- `web_search` — Search the web and return relevant excerpts
- `web_fetch` — Read specific URLs as relevant excerpts or full Markdown
- `web_decisions` — Answer typed questions from current web evidence
- `image_search` — Find images and their source pages (`fast` mode without a key)
- `find_verticals`, `search_vertical` — Discover and search supported verticals

With an API key, the server also offers `web_research` (research one question and return an answer with citations) and `advanced` mode for `image_search`. The server also exposes `send_feedback` for reporting tool issues.

#### Setup

**Method 1: CLI command (Remote MCP, no key)**

```bash
qwen mcp add parallel -t http "https://mcp.parallel.ai/mcp"
```

**Method 2: `settings.json` (Remote MCP, no key)**

```json
{
  "mcpServers": {
    "parallel": {
      "httpUrl": "https://mcp.parallel.ai/mcp"
    }
  }
}
```

**Method 3: CLI command (Remote MCP, with key)**

```bash
qwen mcp add parallel \
  -t http \
  "https://mcp.parallel.ai/mcp" \
  -H "Authorization: Bearer ${PARALLEL_API_KEY}"
```

**Method 4: `settings.json` (Remote MCP, with key)**

```json
{
  "mcpServers": {
    "parallel": {
      "httpUrl": "https://mcp.parallel.ai/mcp",
      "headers": {
        "Authorization": "Bearer ${PARALLEL_API_KEY}"
      }
    }
  }
}
```

Replace `${PARALLEL_API_KEY}` with your actual API key, or set it as an environment variable.
Without an API key, use Method 1 or Method 2 and omit the `Authorization` header; sending an unset `${PARALLEL_API_KEY}` header returns HTTP 401.

---

### WebRouter

WebRouter runs as a local stdio MCP server and routes web searches and page-reading requests to external services. Without provider credentials, the default router tries keyless services in order. Search stops at the first service that returns results. Page reading can retry URLs that a service could not read.

- `search` can send the query to Nimble (`sdk.nimbleway.com`), Tavily (`api.tavily.com`), You.com MCP (`api.you.com`), Exa MCP (`mcp.exa.ai`), Parallel Search MCP (`search.parallel.ai`), and Keenable (`api.keenable.ai`), in that order.
- `extract` can send page URLs to Nimble (`sdk.nimbleway.com`), Tavily (`api.tavily.com`), Jina Reader (`r.jina.ai`), Firecrawl (`api.firecrawl.dev`), and Keenable (`api.keenable.ai`), in that order.

Local stdio carries requests between Qwen Code and WebRouter. The fallback services still receive the queries or URLs sent to them. The server can pick up credentials from its environment and configured or discovered `.env` files. Run it without those credentials to use the keyless routes. If you configure credentials, eligible authenticated services can also receive requests and may charge for them. See the [WebRouter MCP documentation](https://docs.webrouter.net/mcp-server) for credential sources and routing options.

#### Setup

Install [uv](https://docs.astral.sh/uv/getting-started/installation/) so `uvx` is available on your PATH. Register the server, then confirm it shows as connected:

```bash
qwen mcp add web-router uvx --from "webrouter[mcp]" web-router-mcp
qwen mcp list
```

In Qwen Code, try asking “Use WebRouter to find the Python pathlib documentation.” Use the `search` tool for queries and `extract` for URLs you already have.

---

### Keenable

Keenable's hosted MCP server, providing semantic web search and page reading without an API key, with optional keyed access for higher per-organization limits. Search queries, search objectives, fetched URLs, fetch prompts, results, and client IP addresses are sent to and logged by Keenable on keyless requests and accounts on the default data policy (don't send secrets or personal data in queries or URLs). See Keenable's [Data and privacy](https://docs.keenable.ai/data-privacy), [Privacy Policy](https://keenable.ai/privacy), and [Terms of Service](https://keenable.ai/terms) for details.

- **Documentation:** https://docs.keenable.ai/mcp-server
- **Cost:** Free without an API key within per-IP rate limits; an API key gives higher per-organization limits and a monthly free allowance (see [pricing](https://docs.keenable.ai/pricing) and [current rate limits](https://docs.keenable.ai/rate-limits))
- **Get API Key:** Not needed for keyless use. For keyed access: https://keenable.ai (see [Authentication](https://docs.keenable.ai/authentication))
- **Best for:** Keyless web search and page reading on providers that cannot back the built-in `web_search` tool (such as OpenRouter, DeepSeek, or local models), with optional keyed access for higher limits

#### Available Tools

Without an API key, the server exposes three tools:

- `search_web_pages` — Semantic web search returning ranked results with titles, URLs, and snippets (supports domain, date, and result-count filters)
- `fetch_page_content` — Fetch and read a web page's content as clean text/Markdown
- `get_billing` — Check current usage and billing status

#### Setup

**Method 1: CLI command (Remote MCP, no key)**

```bash
qwen mcp add keenable -t http "https://api.keenable.ai/mcp"
```

**Method 2: `settings.json` (Remote MCP, no key)**

```json
{
  "mcpServers": {
    "keenable": {
      "httpUrl": "https://api.keenable.ai/mcp"
    }
  }
}
```

**Method 3: CLI command (Remote MCP, with key)**

```bash
qwen mcp add keenable \
  -t http \
  "https://api.keenable.ai/mcp" \
  -H "X-API-Key: ${KEENABLE_API_KEY}"
```

**Method 4: `settings.json` (Remote MCP, with key)**

```json
{
  "mcpServers": {
    "keenable": {
      "httpUrl": "https://api.keenable.ai/mcp",
      "headers": {
        "X-API-Key": "${KEENABLE_API_KEY}"
      }
    }
  }
}
```

Replace `${KEENABLE_API_KEY}` with your actual Keenable API key, or set it as an environment variable.
Without an API key, use Method 1 or Method 2 and omit the `X-API-Key` header; sending an invalid or unset `X-API-Key` header returns HTTP 401. If a client fails on OAuth discovery without a key, use `https://api.keenable.ai/mcp-public` instead.

---

### Olostep

Olostep's hosted MCP server, with web search, page reading as Markdown, answers with sources, site maps, crawls and batch scraping. Search queries, the URLs you ask it to read, map or crawl, and the questions you send to `answers` are sent to Olostep. See Olostep's [Privacy Policy](https://www.olostep.com/privacy-policy) and [Terms of Service](https://www.olostep.com/terms) for data handling details.

- **Documentation:** https://docs.olostep.com/integrations/mcp-server
- **Cost:** Paid (new accounts get 500 free credits, no credit card required)
- **Get API Key:** https://www.olostep.com/dashboard/api-keys
- **Best for:** Searching and then reading the result pages as Markdown with one server, including pages that only render their text with JavaScript

#### Available Tools

- `search_web` — Web search with up to 25 results (URL, title, description), with optional domain filters and an option to return each result page as Markdown
- `scrape_website` — Read one URL as Markdown, HTML, text or JSON, after rendering JavaScript
- `answers` — Answer a question from the live web with its source URLs, optionally as JSON
- `create_map` — List the URLs on a website without their content

The server also exposes `create_crawl` and `get_crawl_results` for reading a whole site or section, and `batch_scrape_urls` and `get_batch_results` for scraping a list of up to 100k URLs.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add olostep \
  -t http \
  "https://mcp.olostep.com/mcp" \
  -H "Authorization: Bearer ${OLOSTEP_API_KEY}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "olostep": {
      "httpUrl": "https://mcp.olostep.com/mcp",
      "headers": {
        "Authorization": "Bearer ${OLOSTEP_API_KEY}"
      }
    }
  }
}
```

Replace `${OLOSTEP_API_KEY}` with your actual API key, or set it as an environment variable.

---

### Searlo

Searlo's hosted MCP server, with web, news, maps, image and shopping search for a chosen country, scholar search, and answers from ChatGPT, Gemini and Copilot with the sites they cite. Search queries and the questions you put to an assistant are sent to Searlo, which passes them on to the search engine or the assistant that answers. See Searlo's [Privacy Policy](https://searlo.tech/privacy) and [Terms](https://searlo.tech/terms) for data handling details.

- **Documentation:** https://searlo.tech/docs/mcp-server
- **Cost:** Paid (prepaid credits; new accounts get free credits, no credit card required)
- **Get API Key:** https://dashboard.searlo.tech
- **Best for:** Search results as another country sees them, local businesses and shop prices as rows, and checking what AI assistants answer and cite

#### Available Tools

- `web_search` — Web results with title, link, domain and snippet, by country
- `news_search` — Articles with publisher and date, with an optional time window
- `maps_search` — Local businesses with address, rating, phone and opening state
- `ai_answer` — The answer of ChatGPT, Gemini or Copilot to one question, with the domains it cites

The server also exposes `image_search`, `shopping_search`, `scholar_search`, free tools for the balance and usage of a Searlo account, and some others.

#### Setup

**Method 1: CLI command (Remote MCP)**

```bash
qwen mcp add searlo \
  -t http \
  "https://api.searlo.tech/api/v1/mcp" \
  -H "X-API-Key: ${SEARLO_API_KEY}"
```

**Method 2: `settings.json` (Remote MCP)**

```json
{
  "mcpServers": {
    "searlo": {
      "httpUrl": "https://api.searlo.tech/api/v1/mcp",
      "headers": {
        "X-API-Key": "${SEARLO_API_KEY}"
      }
    }
  }
}
```

Replace `${SEARLO_API_KEY}` with your Searlo API key, or set it as an environment variable. The key goes in the `X-API-Key` header.
