// Shared by the Chrome and Firefox presenton.ai flows.

/**
 * Links inside the first navigation landmark of a read_page tree, with their
 * targets. Lines look like `- link "Pricing" [e6] url=https://…`, indented
 * under their parent.
 */
export function topNavLinks(tree: string): Array<{ name: string; ref: string; url?: string }> {
  const lines = tree.split("\n");
  const indent = (l: string) => l.length - l.trimStart().length;
  const start = lines.findIndex((l) => /^\s*(- )?navigation\b/.test(l));
  if (start < 0) return [];
  const links: Array<{ name: string; ref: string; url?: string }> = [];
  for (const line of lines.slice(start + 1)) {
    if (indent(line) <= indent(lines[start]!)) break;
    const m = /^\s*(?:- )?link "([^"]+)" \[(e\d+)\](.*)$/.exec(line);
    if (m && !/offscreen/.test(m[3]!)) links.push({ name: m[1]!, ref: m[2]!, url: /url=(\S+)/.exec(m[3]!)?.[1] });
  }
  return links;
}
