// remark-gfm's autolink literal extension runs until ASCII whitespace or `<`,
// so CJK prose glued to a URL is absorbed into its destination. The plain-text
// path (utils/linkify.ts) stops at the first non-ASCII character instead;
// this plugin aligns the Markdown path with that semantic. At the mdast level
// a bare literal is indistinguishable from `<url>` and `[url](url)`, so the
// plugin re-reads the source span: only a span that is exactly the url is a
// bare literal; author-declared forms stay intact.
const TRAILING_NON_ASCII = /\P{ASCII}+$/u;
const HTTP_URL = /^https?:\/\//i;
const HAS_HOST = /^https?:\/\/./i;

interface TreeNode {
  type: string;
  children?: TreeNode[];
  url?: string;
  value?: string;
  position?: { start?: { offset?: number }; end?: { offset?: number } };
}

interface SourceFile {
  value?: unknown;
}

function isBareLiteral(
  node: TreeNode,
  source: string | null,
): node is TreeNode & { url: string; children: TreeNode[] } {
  if (
    node.type !== 'link' ||
    typeof node.url !== 'string' ||
    !Array.isArray(node.children) ||
    node.children.length !== 1 ||
    node.children[0].type !== 'text' ||
    !HTTP_URL.test(node.url)
  ) {
    return false;
  }
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (typeof start !== 'number' || typeof end !== 'number' || source === null) {
    return false;
  }
  return source.slice(start, end) === node.url;
}

function demote(children: TreeNode[], index: number, value: string): void {
  const previous = children[index - 1];
  children.splice(index, 1);
  if (previous?.type === 'text')
    previous.value = (previous.value ?? '') + value;
  else children.splice(index, 0, { type: 'text', value });
}

function walk(parent: TreeNode, source: string | null): void {
  const children = parent.children;
  if (!children) return;
  for (let i = children.length - 1; i >= 0; i--) {
    const child = children[i];
    if (isBareLiteral(child, source)) {
      const url = child.url;
      const trimmed = url.replace(TRAILING_NON_ASCII, '');
      if (!HAS_HOST.test(trimmed)) {
        demote(children, i, url);
        continue;
      }
      if (trimmed === url) continue;
      // The link keeps its original span, which now also covers the trailing
      // prose; react-markdown renders from url/children, not from positions.
      child.url = trimmed;
      child.children[0].value = trimmed;
      children.splice(i + 1, 0, {
        type: 'text',
        value: url.slice(trimmed.length),
      });
      continue;
    }
    walk(child, source);
  }
}

export function remarkCjkAutolinkBoundary() {
  return (tree: TreeNode, file: SourceFile): void => {
    const source = typeof file?.value === 'string' ? file.value : null;
    walk(tree, source);
  };
}
