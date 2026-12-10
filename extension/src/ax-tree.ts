// Accessibility snapshot: turns the AX trees CDP returns
// (Accessibility.getFullAXTree, one per frame) into a compact tree of
// role / name / value / state lines, with short refs (e1, e2, ...) on the
// nodes an agent acts on. Pure: the CDP calls live in page-reader.ts.

export interface AXValue {
  type?: string;
  value?: unknown;
}

export interface AXProperty {
  name: string;
  value: AXValue;
}

/** The subset of CDP's Accessibility.AXNode used here. */
export interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: AXValue;
  name?: AXValue;
  value?: AXValue;
  properties?: AXProperty[];
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
}

/** One frame's AX nodes plus the child frames it hosts. */
export interface FrameInput {
  nodes: AXNode[];
  /**
   * Child frames keyed by the backendNodeId of their owner <iframe>. A string
   * is the reason the frame isn't expanded.
   */
  frames?: Map<number, FrameInput | string>;
}

/** CSS-pixel rectangle in viewport coordinates. */
export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BuildOptions {
  /**
   * Boxes of interactive nodes by backendNodeId. null = no layout box (not
   * rendered); a missing entry = not measured (kept). Nodes with a null or
   * zero-size box are left out with their subtree.
   */
  boxes?: Map<number, Box | null>;
  /** Viewport size; nodes entirely outside it are marked offscreen. */
  viewport?: { width: number; height: number };
  /**
   * DOM nodes (backendNodeIds) left out with their subtree: the Hermes
   * overlay, which must never show up or get a ref.
   */
  exclude?: ReadonlySet<number>;
}

export interface SnapNode {
  role: string;
  name: string;
  value?: string;
  /** States and attributes, rendered after the name: "focused", "level=2". */
  props: string[];
  ref?: string;
  backendNodeId?: number;
  /** Why an iframe's content is missing. */
  note?: string;
  children: SnapNode[];
}

export interface RefTarget {
  backendNodeId: number;
  role: string;
  name: string;
}

export interface Snapshot {
  /** Top-level nodes (normally one RootWebArea). */
  roots: SnapNode[];
  refs: Map<string, RefTarget>;
  framesNotExpanded: number;
}

export const INTERACTIVE_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "treeitem",
  "ColorWell",
  "Date",
  "DateTime",
  "InputTime",
  "PopUpButton",
  "ToggleButton",
  "DisclosureTriangle",
]);

export const LANDMARK_ROLES = new Set([
  "banner",
  "main",
  "navigation",
  "contentinfo",
  "complementary",
  "search",
  "form",
  "region",
  "dialog",
  "alertdialog",
]);

/** Unnamed wrappers that add nothing; their children take their place. */
const COLLAPSIBLE_ROLES = new Set([
  "generic",
  "none",
  "presentation",
  "LabelText",
  "paragraph",
  "Section",
  "GenericContainer",
  "group",
  "Div",
  "Pre",
  "Abbr",
  "Ruby",
  "time",
  "emphasis",
  "strong",
  "mark",
  "code",
  "subscript",
  "superscript",
  "insertion",
  "deletion",
  "LineBreak",
  "ListMarker",
]);

/** Never shown. */
const DROPPED_ROLES = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);

const MAX_NAME = 120;
const MAX_VALUE = 120;
const MAX_URL = 100;
const MAX_OPTIONS = 25;

const NOT_EXPANDED = "frame not expanded: cross-origin or not loaded";

function str(v: AXValue | undefined): string {
  const raw = v?.value;
  if (raw === undefined || raw === null) return "";
  return String(raw).replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function prop(node: AXNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value.value;
}

function roleOf(node: AXNode): string {
  return str(node.role) || "none";
}

/** Nodes worth a ref: controls, landmarks, and anything focusable. */
export function wantsRef(node: AXNode): boolean {
  if (node.ignored || node.backendDOMNodeId === undefined) return false;
  const role = roleOf(node);
  if (INTERACTIVE_ROLES.has(role) || LANDMARK_ROLES.has(role)) return true;
  return prop(node, "focusable") === true && role !== "RootWebArea" && role !== "Iframe" && role !== "MenuListPopup";
}

/** Interactive nodes (not landmarks) whose layout box decides whether they are shown. */
function isInteractive(node: AXNode): boolean {
  return wantsRef(node) && !LANDMARK_ROLES.has(roleOf(node));
}

/** backendNodeIds of every interactive node in a frame and its child frames: the boxes to measure. */
export function boxCandidates(input: FrameInput, exclude?: ReadonlySet<number>): number[] {
  const ids: number[] = [];
  const visit = (frame: FrameInput) => {
    for (const node of frame.nodes) {
      if (isInteractive(node) && !exclude?.has(node.backendDOMNodeId!)) ids.push(node.backendDOMNodeId!);
    }
    for (const child of frame.frames?.values() ?? []) if (typeof child !== "string") visit(child);
  };
  visit(input);
  return ids;
}

function nodeProps(node: AXNode, role: string): string[] {
  const out: string[] = [];
  const flag = (name: string, label = name) => {
    if (prop(node, name) === true) out.push(label);
  };
  if (role !== "RootWebArea") flag("focused");
  flag("disabled");
  const checked = prop(node, "checked");
  if (checked === "true" || checked === true) out.push("checked");
  else if (checked === "mixed") out.push("mixed");
  const pressed = prop(node, "pressed");
  if (pressed === "true" || pressed === true) out.push("pressed");
  else if (pressed === "mixed") out.push("pressed=mixed");
  flag("selected");
  const expanded = prop(node, "expanded");
  if (expanded === true) out.push("expanded");
  else if (expanded === false && role !== "combobox") out.push("collapsed");
  flag("required");
  flag("readonly");
  flag("modal");
  const invalid = prop(node, "invalid");
  if (invalid !== undefined && invalid !== "false" && invalid !== false) out.push("invalid");
  const level = prop(node, "level");
  if (typeof level === "number" && role === "heading") out.push(`level=${level}`);
  const url = prop(node, "url");
  if (role === "link" && typeof url === "string" && url) out.push(`url=${clip(url, MAX_URL)}`);
  return out;
}

function intersects(box: Box, viewport: { width: number; height: number }): boolean {
  return box.x + box.width > 0 && box.y + box.height > 0 && box.x < viewport.width && box.y < viewport.height;
}

export function buildSnapshot(input: FrameInput, options: BuildOptions = {}): Snapshot {
  const refs = new Map<string, RefTarget>();
  let framesNotExpanded = 0;

  const buildFrame = (frame: FrameInput): SnapNode[] => {
    const byId = new Map(frame.nodes.map((n) => [n.nodeId, n]));
    const root = frame.nodes.find((n) => n.parentId === undefined || !byId.has(n.parentId)) ?? frame.nodes[0];
    if (!root) return [];

    const buildChildren = (node: AXNode): SnapNode[] =>
      (node.childIds ?? []).flatMap((id) => {
        const child = byId.get(id);
        return child ? build(child) : [];
      });

    const build = (node: AXNode): SnapNode[] => {
      const role = roleOf(node);
      if (DROPPED_ROLES.has(role)) return [];
      const backendId = node.backendDOMNodeId;
      if (backendId !== undefined && options.exclude?.has(backendId)) return [];
      if (node.ignored) return buildChildren(node);

      const props = nodeProps(node, role);
      if (backendId !== undefined && isInteractive(node) && options.boxes?.has(backendId)) {
        const box = options.boxes.get(backendId);
        if (!box || box.width <= 0 || box.height <= 0) return []; // hidden or zero-size
        if (options.viewport && !intersects(box, options.viewport)) props.push("offscreen");
      }

      const out: SnapNode = { role, name: clip(str(node.name), MAX_NAME), props, children: [] };
      const value = str(node.value);
      if (value && role !== "StaticText") out.value = clip(value, MAX_VALUE);
      if (wantsRef(node)) {
        out.ref = `e${refs.size + 1}`;
        out.backendNodeId = backendId;
        refs.set(out.ref, { backendNodeId: backendId!, role, name: out.name });
      }

      if (role === "Iframe") {
        const child = backendId === undefined ? undefined : frame.frames?.get(backendId);
        if (child && typeof child !== "string") {
          out.children = buildFrame(child);
        } else {
          out.note = typeof child === "string" ? child : NOT_EXPANDED;
          framesNotExpanded++;
        }
        return [out];
      }

      // A <select>: list its options inline instead of as child nodes.
      const popup = (node.childIds ?? []).map((id) => byId.get(id)).find((c) => c && roleOf(c) === "MenuListPopup");
      if (popup) {
        const opts = (popup.childIds ?? []).map((id) => byId.get(id)).filter((c): c is AXNode => !!c && !c.ignored);
        const names = opts.slice(0, MAX_OPTIONS).map((o) => JSON.stringify(clip(str(o.name), 60)));
        if (opts.length > MAX_OPTIONS) names.push(`+${opts.length - MAX_OPTIONS} more`);
        out.props.push(`options=[${names.join(", ")}]`);
        return [out];
      }

      let children = buildChildren(node);
      // Text that only repeats this node's name ("button "Go"" > text "Go").
      if (out.name) children = children.filter((c) => !(c.role === "StaticText" && out.name.includes(c.name)));
      out.children = children;

      if (role === "StaticText") return out.name ? [out] : [];
      if (COLLAPSIBLE_ROLES.has(role) && !out.name && !out.ref && !out.value && out.props.length === 0) return children;
      return [out];
    };

    return build(root);
  };

  const roots = buildFrame(input);
  return { roots, refs, framesNotExpanded };
}

/** One node as a single line (no indentation). */
export function formatNode(node: SnapNode): string {
  const role = node.role === "StaticText" ? "text" : node.role;
  let line = role;
  if (node.name) line += ` ${JSON.stringify(node.name)}`;
  if (node.ref) line += ` [${node.ref}]`;
  if (node.value !== undefined) line += ` value=${JSON.stringify(node.value)}`;
  if (node.props.length) line += ` ${node.props.join(" ")}`;
  if (node.note) line += ` (${node.note})`;
  return line;
}

export type RenderFilter = "interactive" | "all";

export interface RenderOptions {
  filter?: RenderFilter;
  maxChars?: number;
}

export interface Rendered {
  text: string;
  truncated: boolean;
  /** Length the untruncated text would have had. */
  totalChars: number;
  lines: number;
  totalLines: number;
}

/** In the interactive view: nodes that keep their own line. */
function keptInteractive(node: SnapNode): boolean {
  return (
    node.ref !== undefined ||
    node.role === "heading" ||
    node.role === "RootWebArea" ||
    node.role === "Iframe" ||
    node.note !== undefined
  );
}

export function snapshotLines(snapshot: Snapshot, filter: RenderFilter = "all"): string[] {
  const lines: string[] = [];
  const walk = (node: SnapNode, depth: number) => {
    const keep = filter === "all" || keptInteractive(node);
    if (keep) lines.push(`${"  ".repeat(depth)}- ${formatNode(node)}`);
    for (const child of node.children) walk(child, keep ? depth + 1 : depth);
  };
  for (const root of snapshot.roots) walk(root, 0);
  return lines;
}

/** Render to text, cut at maxChars on a line boundary with a note saying so. */
export function renderSnapshot(snapshot: Snapshot, options: RenderOptions = {}): Rendered {
  const lines = snapshotLines(snapshot, options.filter ?? "all");
  const totalChars = lines.reduce((n, l) => n + l.length + 1, 0) - (lines.length ? 1 : 0);
  const max = options.maxChars ?? Number.POSITIVE_INFINITY;
  if (totalChars <= max) {
    return { text: lines.join("\n"), truncated: false, totalChars, lines: lines.length, totalLines: lines.length };
  }
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length ? 1 : 0);
    if (used + cost > max) break;
    kept.push(line);
    used += cost;
  }
  const note =
    `… truncated: showing ${kept.length} of ${lines.length} lines (${used} of ${totalChars} chars). ` +
    `Use filter "interactive", find, or a larger max_chars to see the rest.`;
  return {
    text: kept.length ? `${kept.join("\n")}\n${note}` : note,
    truncated: true,
    totalChars,
    lines: kept.length,
    totalLines: lines.length,
  };
}

export interface FindQuery {
  query?: string;
  role?: string;
  limit?: number;
}

export interface FoundNode {
  ref?: string;
  within?: string;
  line: string;
}

/** Text / role search over a snapshot. Nodes without a ref report their nearest ancestor's. */
export function findNodes(snapshot: Snapshot, q: FindQuery): { matches: FoundNode[]; total: number } {
  const needle = q.query?.trim().toLowerCase();
  const role = q.role?.trim().toLowerCase();
  const limit = q.limit ?? 20;
  const matches: FoundNode[] = [];
  let total = 0;
  const walk = (node: SnapNode, ancestorRef: string | undefined) => {
    const nodeRole = node.role === "StaticText" ? "text" : node.role;
    const roleOk = !role || nodeRole.toLowerCase() === role;
    const haystack = `${node.name}\n${node.value ?? ""}\n${node.props.join(" ")}`.toLowerCase();
    const textOk = !needle || haystack.includes(needle);
    if (roleOk && textOk) {
      total++;
      if (matches.length < limit) {
        const match: FoundNode = { line: formatNode(node) };
        if (node.ref) match.ref = node.ref;
        else if (ancestorRef) match.within = ancestorRef;
        matches.push(match);
      }
    }
    for (const child of node.children) walk(child, node.ref ?? ancestorRef);
  };
  for (const root of snapshot.roots) walk(root, undefined);
  return { matches, total };
}
