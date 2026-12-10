import { describe, expect, it } from "vitest";
import {
  boxCandidates,
  buildSnapshot,
  findNodes,
  renderSnapshot,
  type AXNode,
  type Box,
  type FrameInput,
} from "../src/ax-tree.js";

let nextId = 1;

/** Tiny builder for AX trees: n(role, name, opts, ...children). */
interface Spec {
  role: string;
  name?: string;
  value?: string;
  ignored?: boolean;
  props?: Record<string, unknown>;
  backend?: number;
  children?: Spec[];
}

const n = (role: string, name?: string, opts: Partial<Spec> = {}, ...children: Spec[]): Spec => ({
  role,
  name,
  ...opts,
  children,
});

function flatten(spec: Spec): AXNode[] {
  const out: AXNode[] = [];
  const visit = (s: Spec, parentId?: string): string => {
    const id = String(nextId++);
    const node: AXNode = {
      nodeId: id,
      ignored: s.ignored ?? false,
      role: { type: "role", value: s.role },
      backendDOMNodeId: s.backend ?? Number(id) + 1000,
      childIds: [],
      properties: Object.entries(s.props ?? {}).map(([name, value]) => ({ name, value: { type: "x", value } })),
    };
    if (parentId) node.parentId = parentId;
    if (s.name !== undefined) node.name = { type: "computedString", value: s.name };
    if (s.value !== undefined) node.value = { type: "string", value: s.value };
    out.push(node);
    node.childIds = (s.children ?? []).map((c) => visit(c, id));
    return id;
  };
  visit(spec);
  return out;
}

const text = (t: string) => n("StaticText", t, {}, n("InlineTextBox", t));
const focusable = { focusable: true };

function page(): Spec {
  return n(
    "RootWebArea",
    "Test page",
    { props: { focusable: true, focused: true } },
    n(
      "none",
      undefined,
      { ignored: true },
      n("banner", "", {}, n("navigation", "", {}, n("link", "Home", { props: { ...focusable, url: "https://x/" } }, text("Home")))),
      n(
        "main",
        "",
        {},
        n("heading", "Form page", { props: { level: 1 } }, text("Form page")),
        n(
          "form",
          "Signup",
          {},
          n("LabelText", "", {}, text("Name "), n("textbox", "Name", { value: "abc", props: { ...focusable, focused: true, required: true } })),
          n(
            "combobox",
            "Color",
            { value: "Red", props: { ...focusable, expanded: false } },
            n("MenuListPopup", "", {}, n("option", "Red", { props: { selected: true } }), n("option", "Green")),
          ),
          n("generic", "", {}, n("checkbox", "Agree", { props: { ...focusable, checked: "true" } })),
          n("button", "Go", { props: focusable }, text("Go")),
          n("button", "Zero", { props: focusable, backend: 9001 }, text("Zero")),
          n("button", "Gone", { props: focusable, backend: 9002 }, text("Gone")),
          n("button", "Far", { props: focusable, backend: 9003 }, text("Far")),
        ),
        n("paragraph", "", {}, text("Some paragraph text here.")),
      ),
      n("Iframe", "", { backend: 7000 }),
      n("Iframe", "", { backend: 7001 }),
    ),
  );
}

function input(): FrameInput {
  const child = { nodes: flatten(n("RootWebArea", "child", {}, n("button", "Inner", { props: focusable }, text("Inner")))) };
  return { nodes: flatten(page()), frames: new Map<number, FrameInput | string>([[7000, child]]) };
}

const boxes = new Map<number, Box | null>([
  [9001, { x: 10, y: 10, width: 0, height: 0 }],
  [9002, null],
  [9003, { x: 0, y: 2000, width: 50, height: 20 }],
]);
const viewport = { width: 1000, height: 600 };

describe("buildSnapshot + renderSnapshot", () => {
  it("compacts the tree: refs on controls and landmarks, wrappers collapsed, text deduplicated", () => {
    const snap = buildSnapshot(input(), { boxes, viewport });
    const { text: out, truncated } = renderSnapshot(snap);
    expect(truncated).toBe(false);
    expect(out).toBe(
      [
        '- RootWebArea "Test page"',
        "  - banner [e1]",
        "    - navigation [e2]",
        '      - link "Home" [e3] url=https://x/',
        "  - main [e4]",
        '    - heading "Form page" level=1',
        '    - form "Signup" [e5]',
        '      - text "Name"',
        '      - textbox "Name" [e6] value="abc" focused required',
        '      - combobox "Color" [e7] value="Red" options=["Red", "Green"]',
        '      - checkbox "Agree" [e8] checked',
        '      - button "Go" [e9]',
        '      - button "Far" [e10] offscreen',
        '    - text "Some paragraph text here."',
        "  - Iframe",
        '    - RootWebArea "child"',
        '      - button "Inner" [e11]',
        "  - Iframe (frame not expanded: cross-origin or not loaded)",
      ].join("\n"),
    );
    expect(snap.framesNotExpanded).toBe(1);
    expect(snap.refs.size).toBe(11);
    expect(snap.refs.get("e9")).toMatchObject({ role: "button", name: "Go" });
  });

  it("skips hidden and zero-size controls with their subtree, without spending refs on them", () => {
    const snap = buildSnapshot(input(), { boxes, viewport });
    const names = [...snap.refs.values()].map((r) => r.name);
    expect(names).not.toContain("Zero");
    expect(names).not.toContain("Gone");
    expect(renderSnapshot(snap).text).not.toMatch(/Zero|Gone/);
  });

  it("keeps controls that were not measured", () => {
    const snap = buildSnapshot(input());
    expect([...snap.refs.values()].map((r) => r.name)).toContain("Zero");
  });

  it("interactive filter keeps controls, landmarks, headings and frames", () => {
    const snap = buildSnapshot(input(), { boxes, viewport });
    const { text: out } = renderSnapshot(snap, { filter: "interactive" });
    expect(out).not.toContain("text ");
    expect(out).toContain('    - heading "Form page" level=1');
    expect(out).toContain('      - button "Go" [e9]');
    expect(out).toContain('  - Iframe\n    - RootWebArea "child"\n      - button "Inner" [e11]');
    expect(out.split("\n")[0]).toBe('- RootWebArea "Test page"');
  });

  it("refs are the same whatever the filter", () => {
    const a = buildSnapshot(input(), { boxes, viewport });
    const all = renderSnapshot(a, { filter: "all" }).text;
    const interactive = renderSnapshot(a, { filter: "interactive" }).text;
    for (const ref of a.refs.keys()) {
      expect(all).toContain(`[${ref}]`);
      expect(interactive).toContain(`[${ref}]`);
    }
  });

  it("reports a frame it could not read with its reason", () => {
    const frames = new Map<number, FrameInput | string>([[7000, "frame not expanded: boom"], [7001, "frame not expanded: x"]]);
    const snap = buildSnapshot({ nodes: flatten(page()), frames });
    expect(snap.framesNotExpanded).toBe(2);
    expect(renderSnapshot(snap).text).toContain("- Iframe (frame not expanded: boom)");
  });

  it("clips long names and lists at most 25 options", () => {
    const long = "x".repeat(500);
    const options = Array.from({ length: 30 }, (_, i) => n("option", `o${i}`));
    const snap = buildSnapshot({
      nodes: flatten(
        n(
          "RootWebArea",
          "p",
          {},
          n("button", long, { props: focusable }),
          n("combobox", "Big", { props: focusable }, n("MenuListPopup", "", {}, ...options)),
        ),
      ),
    });
    const out = renderSnapshot(snap).text;
    expect(out).toContain(`"${"x".repeat(119)}…"`);
    expect(out).toContain('"o24", +5 more]');
    expect(snap.refs.size).toBe(2); // options inside a select get no refs
  });

  it("leaves out excluded DOM nodes (the overlay) with their subtree, even when reparented or ignored", () => {
    const overlayPage = () =>
      flatten(
        n(
          "RootWebArea",
          "p",
          {},
          n("button", "Page", { props: focusable }),
          // The overlay host as Chrome exposes it once aria-hidden stops applying...
          n(
            "generic",
            "",
            { backend: 500 },
            n("toolbar", "", { backend: 501 }, n("image", "", { backend: 502 }), text("Hermes is controlling this tab")),
            n("button", "Pause", { props: focusable, backend: 503 }),
          ),
          // ...and a control of it that Chrome hung elsewhere in the tree.
          n("none", undefined, { ignored: true, backend: 504 }, n("button", "Stop", { props: focusable, backend: 505 })),
        ),
      );
    const all = buildSnapshot({ nodes: overlayPage() });
    expect(renderSnapshot(all).text).toMatch(/Pause/);
    const exclude = new Set([500, 501, 502, 503, 504, 505]);
    const snap = buildSnapshot({ nodes: overlayPage() }, { exclude });
    expect(renderSnapshot(snap).text).toBe('- RootWebArea "p"\n  - button "Page" [e1]');
    expect([...snap.refs.values()].map((r) => r.name)).toEqual(["Page"]);
    // The text under the toolbar isn't in the set: it goes with its parent.
    expect(findNodes(snap, { query: "Hermes" }).total).toBe(0);
    // Excluded controls aren't measured either.
    expect(boxCandidates({ nodes: overlayPage() }, exclude)).toHaveLength(1);
  });
});

describe("truncation", () => {
  const big = (): FrameInput => ({
    nodes: flatten(
      n("RootWebArea", "big", {}, ...Array.from({ length: 200 }, (_, i) => n("button", `Button number ${i}`, { props: focusable }))),
    ),
  });

  it("cuts at max chars on a line boundary and says how much is missing", () => {
    const snap = buildSnapshot(big());
    const full = renderSnapshot(snap);
    const cut = renderSnapshot(snap, { maxChars: 1000 });
    expect(cut.truncated).toBe(true);
    expect(cut.totalChars).toBe(full.text.length);
    const [body, note] = [cut.text.slice(0, cut.text.lastIndexOf("\n")), cut.text.slice(cut.text.lastIndexOf("\n") + 1)];
    expect(body.length).toBeLessThanOrEqual(1000);
    expect(full.text.startsWith(body)).toBe(true);
    expect(body.endsWith("]")).toBe(true); // whole lines only
    expect(note).toMatch(new RegExp(`^… truncated: showing ${cut.lines} of 201 lines \\(\\d+ of ${full.text.length} chars\\)`));
    expect(note).toContain("max_chars");
  });

  it("does not truncate text that fits exactly", () => {
    const snap = buildSnapshot(big());
    const full = renderSnapshot(snap);
    expect(renderSnapshot(snap, { maxChars: full.text.length }).truncated).toBe(false);
    expect(renderSnapshot(snap, { maxChars: full.text.length - 1 }).truncated).toBe(true);
  });
});

describe("boxCandidates", () => {
  it("lists interactive nodes in all frames, not landmarks", () => {
    const ids = boxCandidates(input());
    expect(ids).toEqual(expect.arrayContaining([9001, 9002, 9003]));
    const nodes = input().nodes;
    const main = nodes.find((x) => x.role?.value === "main")!;
    expect(ids).not.toContain(main.backendDOMNodeId);
    expect(ids.length).toBe(11); // link, textbox, combobox, checkbox, 4 buttons in form... + Inner
  });
});

describe("findNodes", () => {
  const snap = () => buildSnapshot(input(), { boxes, viewport });

  it("matches names and values case-insensitively", () => {
    expect(findNodes(snap(), { query: "go" })).toEqual({ matches: [{ ref: "e9", line: 'button "Go" [e9]' }], total: 1 });
    expect(findNodes(snap(), { query: "ABC" }).matches[0]).toMatchObject({ ref: "e6" });
  });

  it("filters by role and reports the enclosing ref for text", () => {
    expect(findNodes(snap(), { role: "button" }).matches.map((m) => m.ref)).toEqual(["e9", "e10", "e11"]);
    expect(findNodes(snap(), { query: "paragraph", role: "text" }).matches).toEqual([
      { within: "e4", line: 'text "Some paragraph text here."' },
    ]);
  });

  it("applies the limit but counts every match", () => {
    const found = findNodes(snap(), { role: "button", limit: 1 });
    expect(found.matches).toHaveLength(1);
    expect(found.total).toBe(3);
  });
});
