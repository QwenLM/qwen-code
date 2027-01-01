# Qwen Code Docs Site

A documentation website for Qwen Code built with [Next.js](https://nextjs.org/) and [Nextra](https://nextra.site/).

## Getting Started

### Prerequisites

- Node.js 18+
- npm or yarn

### Installation

```bash
npm install
```

### Setup Content

Prepare the public documentation content from the parent `docs` directory:

```bash
npm run link
```

Edit the source files in `docs/` at the repository root. The link command recreates `docs-site/content/` and excludes internal directories such as `docs/design/`.

- The preview links to `docs/users/` and `docs/developers/`. You can edit files there without rerunning `npm run link`.
- The preview copies `docs/index.md` and `docs/_meta.ts`. After editing either file, rerun `npm run link` from `docs-site/` to refresh the copies.

### Development

Start the development server:

```bash
npm run dev
```

Open [http://localhost:3000](http://localhost:3000) in your browser to see the documentation site.

## Project Structure

```
docs-site/
├── src/
│   └── app/
│       ├── [[...mdxPath]]/    # Dynamic routing for MDX pages
│       │   └── page.jsx
│       └── layout.jsx          # Root layout with navbar and footer
├── mdx-components.js           # MDX component configuration
├── next.config.mjs             # Next.js configuration
└── package.json
```

## License

MIT © Qwen Team
