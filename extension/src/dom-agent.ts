// Firefox page agent: injected once per document into the extension's
// isolated world (scripting.executeScript({ files: ["dom-agent.js"] })), it
// installs globalThis.__hermesDom. The DOM driver calls into it for
// read_page (an accessibility-like tree built from the DOM, in the same
// AXNode shape CDP returns, so ax-tree.ts renders it exactly like Chrome) and
// for synthetic input (DOM events; every event has isTrusted = false).
//
// Element refs: every element the tree mentions gets a number, kept in a
// registry in this world. The registry has a random token; a new document
// gets a new registry (and token), which is how refs go stale on navigation.
import { OVERLAY_HOST_ATTRIBUTE, sensitiveFieldReason } from "@hermes-chrome-control/shared";
import { INTERACTIVE_ROLES, type AXNode, type AXProperty, type Box } from "./ax-tree.js";
import {
  DIALOG_EVENT,
  type AgentFailure,
  type ClickIn,
  type DialogRecord,
  type DomFrame,
  type DomSnapshot,
  type KeyComboIn,
  type KeyDef,
  type PointOut,
} from "./dom-protocol.js";

const MAX_NODES = 20_000;
const MAX_FRAMES = 30;
const MAX_TEXT = 200;
const MAX_TEXT_LENGTH = 100_000;
const MOD = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 } as const;
const BUTTON = { left: 0, middle: 1, right: 2 } as const;
const BUTTONS = { left: 1, right: 2, middle: 4 } as const;

function fail(code: AgentFailure["hermesError"], message: string): never {
  throw { hermesError: code, message } satisfies AgentFailure;
}

interface Registry {
  token: string;
  next: number;
  ids: WeakMap<Element, number>;
  els: Map<number, WeakRef<Element>>;
  hover: WeakRef<Element> | null;
  dialogs: DialogRecord[];
}

const registry: Registry = {
  token: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
  next: 1,
  ids: new WeakMap(),
  els: new Map(),
  hover: null,
  dialogs: [],
};

function idOf(el: Element): number {
  let id = registry.ids.get(el);
  if (id === undefined) {
    id = registry.next++;
    registry.ids.set(el, id);
  }
  registry.els.set(id, new WeakRef(el));
  return id;
}

function element(id: number, token: string): Element {
  if (token !== registry.token) fail("stale", "the page navigated since the last read_page");
  const el = registry.els.get(id)?.deref();
  if (!el || !el.isConnected) fail("stale", "the element is no longer in the page");
  return el;
}

// --- Roles, names, states ----------------------------------------------------------

const SKIP_TAGS = new Set(["script", "style", "noscript", "template", "head", "meta", "link", "title", "base"]);

const NAME_FROM_CONTENT = new Set([
  "button",
  "link",
  "heading",
  "option",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "treeitem",
  "cell",
  "columnheader",
  "rowheader",
  "checkbox",
  "radio",
  "switch",
  "tooltip",
  "DisclosureTriangle",
  "LabelText",
]);

const TEXT_INPUT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

function hasAncestor(el: Element, tags: string[]): boolean {
  for (let p = el.parentElement; p; p = p.parentElement) if (tags.includes(p.localName)) return true;
  return false;
}

function inputRole(el: HTMLInputElement): string | null {
  switch (el.type) {
    case "hidden":
      return null;
    case "button":
    case "submit":
    case "reset":
    case "image":
    case "file":
      return "button";
    case "checkbox":
      return el.getAttribute("role") === "switch" ? "switch" : "checkbox";
    case "radio":
      return "radio";
    case "range":
      return "slider";
    case "number":
      return "spinbutton";
    case "search":
      return el.list ? "combobox" : "searchbox";
    case "date":
      return "Date";
    case "datetime-local":
      return "DateTime";
    case "time":
      return "InputTime";
    case "color":
      return "ColorWell";
    default:
      return el.list ? "combobox" : "textbox";
  }
}

/** The element's role, or null to leave it (and its subtree) out. */
function roleOf(el: Element): string | null {
  const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
  if (explicit) {
    if (explicit === "presentation" || explicit === "none") return isFocusable(el) ? implicitRole(el) : "none";
    return explicit;
  }
  return implicitRole(el);
}

function implicitRole(el: Element): string | null {
  const tag = el.localName;
  switch (tag) {
    case "a":
    case "area":
      return el.hasAttribute("href") ? "link" : "generic";
    case "button":
      return "button";
    case "input":
      return inputRole(el as HTMLInputElement);
    case "textarea":
      return "textbox";
    case "select": {
      const s = el as HTMLSelectElement;
      return s.multiple || s.size > 1 ? "listbox" : "combobox";
    }
    case "option":
      return "option";
    case "optgroup":
      return "group";
    case "img":
      return el.getAttribute("alt") === "" && !el.hasAttribute("aria-label") ? "none" : "img";
    case "svg":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "img" : "none";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading";
    case "nav":
      return "navigation";
    case "main":
      return "main";
    case "aside":
      return "complementary";
    case "header":
      return hasAncestor(el, ["article", "aside", "main", "nav", "section"]) ? "generic" : "banner";
    case "footer":
      return hasAncestor(el, ["article", "aside", "main", "nav", "section"]) ? "generic" : "contentinfo";
    case "section":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "generic";
    case "form":
      return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") || el.hasAttribute("name") ? "form" : "generic";
    case "search":
      return "search";
    case "article":
      return "article";
    case "dialog":
      return "dialog";
    case "ul":
    case "ol":
    case "menu":
      return "list";
    case "li":
      return "listitem";
    case "table":
      return "table";
    case "tr":
      return "row";
    case "td":
      return "cell";
    case "th":
      return el.getAttribute("scope") === "row" ? "rowheader" : "columnheader";
    case "p":
      return "paragraph";
    case "label":
      return "LabelText";
    case "details":
      return "group";
    case "summary":
      return "DisclosureTriangle";
    case "fieldset":
      return "group";
    case "hr":
      return "separator";
    case "progress":
      return "progressbar";
    case "meter":
      return "meter";
    case "output":
      return "status";
    case "blockquote":
      return "blockquote";
    case "figure":
      return "figure";
    case "iframe":
    case "frame":
      return "Iframe";
    case "strong":
    case "b":
      return "strong";
    case "em":
    case "i":
      return "emphasis";
    case "code":
      return "code";
    case "br":
      return "LineBreak";
    default:
      if ((el as HTMLElement).isContentEditable && isEditingHost(el)) return "textbox";
      return "generic";
  }
}

function isEditingHost(el: Element): boolean {
  const ce = el.getAttribute("contenteditable");
  if (ce === null || ce === "false") return false;
  const parent = el.parentElement as HTMLElement | null;
  return !parent || !parent.isContentEditable;
}

const NATIVE_FOCUSABLE = "a[href], area[href], button, input:not([type=hidden]), select, textarea, iframe, summary";

function isDisabled(el: Element): boolean {
  if ((el as HTMLButtonElement).disabled === true) return true;
  return el.getAttribute("aria-disabled") === "true";
}

function isFocusable(el: Element): boolean {
  if ((el as HTMLButtonElement).disabled === true) return false;
  if (el.hasAttribute("tabindex")) return true;
  if ((el as HTMLElement).isContentEditable && isEditingHost(el)) return true;
  return el.matches(NATIVE_FOCUSABLE);
}

function isVisible(el: Element): boolean {
  if (el.getAttribute("aria-hidden") === "true") return false;
  if ((el as HTMLElement).hidden) return false;
  if (typeof el.checkVisibility === "function") {
    if (el.checkVisibility({ visibilityProperty: true } as CheckVisibilityOptions)) return true;
    // display: contents has no box but its children do.
    const style = el.ownerDocument.defaultView?.getComputedStyle(el);
    return style?.display === "contents";
  }
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  return !!style && style.display !== "none" && style.visibility !== "hidden";
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) : s);

/** Visible text of a subtree, images by their alt text, controls left out. */
function textFrom(node: Node, depth = 0): string {
  if (depth > 30) return "";
  if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? "";
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as Element;
  if (SKIP_TAGS.has(el.localName) || el.hasAttribute(OVERLAY_HOST_ATTRIBUTE)) return "";
  if (!isVisible(el)) return "";
  const label = el.getAttribute("aria-label");
  if (label && depth > 0) return ` ${label} `;
  if (el.localName === "img") return ` ${el.getAttribute("alt") ?? ""} `;
  if (el.localName === "br") return " ";
  if (["input", "select", "textarea"].includes(el.localName)) return "";
  let out = "";
  const root = (el as HTMLElement).shadowRoot;
  for (const child of Array.from((root ?? el).childNodes)) {
    out += textFrom(child, depth + 1);
    if (out.length > MAX_TEXT * 4) break;
  }
  const display = el.ownerDocument.defaultView?.getComputedStyle(el).display ?? "inline";
  return display.startsWith("inline") ? out : ` ${out} `;
}

function textOfIds(el: Element, ids: string): string {
  const doc = el.ownerDocument;
  return ids
    .split(/\s+/)
    .map((id) => {
      const ref = doc.getElementById(id);
      return ref ? squash(ref.getAttribute("aria-label") ?? textFrom(ref, 1)) : "";
    })
    .filter(Boolean)
    .join(" ");
}

function nameOf(el: Element, role: string): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const t = textOfIds(el, labelledBy);
    if (t) return clip(t, MAX_TEXT);
  }
  const aria = el.getAttribute("aria-label");
  if (aria && squash(aria)) return clip(squash(aria), MAX_TEXT);
  const tag = el.localName;
  if (tag === "input" || tag === "select" || tag === "textarea" || tag === "meter" || tag === "progress" || tag === "output") {
    const input = el as HTMLInputElement;
    if (tag === "input" && ["button", "submit", "reset"].includes(input.type)) {
      return input.value || (input.type === "submit" ? "Submit" : input.type === "reset" ? "Reset" : "");
    }
    if (tag === "input" && input.type === "image") return el.getAttribute("alt") ?? el.getAttribute("title") ?? "Submit";
    const labels = input.labels ? Array.from(input.labels) : [];
    const fromLabels = squash(labels.map((l) => textFrom(l, 1)).join(" "));
    if (fromLabels) return clip(fromLabels, MAX_TEXT);
    const title = el.getAttribute("title");
    if (title) return clip(squash(title), MAX_TEXT);
    const placeholder = el.getAttribute("placeholder");
    if (placeholder) return clip(squash(placeholder), MAX_TEXT);
    return "";
  }
  if (tag === "img" || tag === "area") return clip(squash(el.getAttribute("alt") ?? el.getAttribute("title") ?? ""), MAX_TEXT);
  if (tag === "fieldset") {
    const legend = el.querySelector(":scope > legend");
    if (legend) return clip(squash(textFrom(legend, 1)), MAX_TEXT);
  }
  if (tag === "figure") {
    const caption = el.querySelector(":scope > figcaption");
    if (caption) return clip(squash(textFrom(caption, 1)), MAX_TEXT);
  }
  if (tag === "table") {
    const caption = (el as HTMLTableElement).caption;
    if (caption) return clip(squash(textFrom(caption, 1)), MAX_TEXT);
  }
  if (tag === "iframe" || tag === "frame") return clip(squash(el.getAttribute("title") ?? el.getAttribute("name") ?? ""), MAX_TEXT);
  if (NAME_FROM_CONTENT.has(role)) {
    const t = squash(textFrom(el));
    if (t) return clip(t, MAX_TEXT);
  }
  if (role === "dialog") {
    const heading = el.querySelector("h1, h2, h3, h4, h5, h6");
    if (heading) return clip(squash(textFrom(heading, 1)), MAX_TEXT);
  }
  const title = el.getAttribute("title");
  return title ? clip(squash(title), MAX_TEXT) : "";
}

function deepActive(doc: Document = document): Element | null {
  let el: Element | null = doc.activeElement;
  for (;;) {
    const root = el && (el as HTMLElement).shadowRoot;
    if (root?.activeElement) {
      el = root.activeElement;
      continue;
    }
    if (el && (el.localName === "iframe" || el.localName === "frame")) {
      let inner: Element | null = null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument?.activeElement ?? null;
      } catch {
        inner = null;
      }
      if (inner) {
        el = inner;
        continue;
      }
    }
    return el;
  }
}

function valueOf(el: Element, role: string): string | undefined {
  const tag = el.localName;
  if (tag === "input") {
    const input = el as HTMLInputElement;
    if (input.type === "password") return input.value ? "•".repeat(Math.min(input.value.length, 12)) : undefined;
    if (["checkbox", "radio", "button", "submit", "reset", "image", "file"].includes(input.type)) return undefined;
    return input.value || undefined;
  }
  if (tag === "textarea") return (el as HTMLTextAreaElement).value || undefined;
  if (tag === "select") {
    const s = el as HTMLSelectElement;
    return s.multiple ? undefined : (s.selectedOptions[0]?.label ?? undefined);
  }
  if (tag === "progress" || tag === "meter") return String((el as HTMLProgressElement).value);
  if (role === "textbox" && (el as HTMLElement).isContentEditable) return squash((el as HTMLElement).innerText ?? "") || undefined;
  const now = el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow");
  return now ?? undefined;
}

function boolProp(props: AXProperty[], name: string, on: boolean): void {
  if (on) props.push({ name, value: { type: "boolean", value: true } });
}

function propsOf(el: Element, role: string, focused: Element | null): AXProperty[] {
  const props: AXProperty[] = [];
  const attr = (n: string) => el.getAttribute(n);
  boolProp(props, "focusable", isFocusable(el));
  boolProp(props, "focused", el === focused);
  boolProp(props, "disabled", isDisabled(el));
  const input = el as HTMLInputElement;
  if (el.localName === "input" && (input.type === "checkbox" || input.type === "radio")) {
    props.push({ name: "checked", value: { type: "tristate", value: input.indeterminate ? "mixed" : String(input.checked) } });
  } else if (attr("aria-checked") !== null) {
    props.push({ name: "checked", value: { type: "tristate", value: attr("aria-checked") } });
  }
  if (attr("aria-pressed") !== null) props.push({ name: "pressed", value: { type: "tristate", value: attr("aria-pressed") } });
  if (el.localName === "option") boolProp(props, "selected", (el as HTMLOptionElement).selected);
  else boolProp(props, "selected", attr("aria-selected") === "true");
  if (el.localName === "summary" && el.parentElement?.localName === "details") {
    props.push({ name: "expanded", value: { type: "booleanOrUndefined", value: (el.parentElement as HTMLDetailsElement).open } });
  } else if (attr("aria-expanded") === "true" || attr("aria-expanded") === "false") {
    props.push({ name: "expanded", value: { type: "booleanOrUndefined", value: attr("aria-expanded") === "true" } });
  }
  boolProp(props, "required", input.required === true || attr("aria-required") === "true");
  boolProp(props, "readonly", (TEXT_INPUT_ROLES.has(role) && input.readOnly === true) || attr("aria-readonly") === "true");
  boolProp(props, "modal", attr("aria-modal") === "true" || (el.localName === "dialog" && el.matches(":modal")));
  const invalid = attr("aria-invalid");
  if (invalid && invalid !== "false") props.push({ name: "invalid", value: { type: "token", value: invalid } });
  if (role === "heading") {
    const level = Number(attr("aria-level") ?? (/^h([1-6])$/.exec(el.localName)?.[1] ?? "2"));
    props.push({ name: "level", value: { type: "integer", value: level } });
  }
  if (role === "link" && (el as HTMLAnchorElement).href) props.push({ name: "url", value: { type: "string", value: (el as HTMLAnchorElement).href } });
  return props;
}

// --- Geometry -----------------------------------------------------------------------

/** Offset of a document's viewport inside the top-level viewport (CSS px). */
function frameOffset(doc: Document): { x: number; y: number } {
  let x = 0;
  let y = 0;
  let win = doc.defaultView;
  for (let i = 0; win && i < 20; i++) {
    let fe: Element | null = null;
    try {
      fe = win.frameElement;
    } catch {
      fe = null;
    }
    if (!fe) break;
    const r = fe.getBoundingClientRect();
    const style = fe.ownerDocument.defaultView?.getComputedStyle(fe);
    x += r.left + (fe as HTMLElement).clientLeft + parseFloat(style?.paddingLeft ?? "0");
    y += r.top + (fe as HTMLElement).clientTop + parseFloat(style?.paddingTop ?? "0");
    win = fe.ownerDocument.defaultView;
  }
  return { x, y };
}

function topRect(el: Element): Box {
  const r = el.getBoundingClientRect();
  const off = frameOffset(el.ownerDocument);
  return { x: r.left + off.x, y: r.top + off.y, width: r.width, height: r.height };
}

function viewport(): { width: number; height: number } {
  return { width: document.documentElement.clientWidth || window.innerWidth, height: document.documentElement.clientHeight || window.innerHeight };
}

// --- Snapshot -----------------------------------------------------------------------

function snapshot(): DomSnapshot {
  registry.els.clear();
  const focused = deepActive();
  let count = 0;
  let textIds = 0;
  let framesLeft = MAX_FRAMES;
  const boxes: Array<[number, Box | null]> = [];

  const buildFrame = (doc: Document): DomFrame => {
    const nodes: AXNode[] = [];
    const frames: Array<[number, DomFrame | string]> = [];
    const rootId = `d${textIds++}`;
    const root: AXNode = {
      nodeId: rootId,
      role: { value: "RootWebArea" },
      name: { value: doc.title },
      childIds: [],
    };
    nodes.push(root);

    const visitChildren = (parent: Element, parentNode: AXNode) => {
      const source: ParentNode = (parent as HTMLElement).shadowRoot ?? parent;
      for (const child of Array.from(source.childNodes)) {
        if (count >= MAX_NODES) return;
        if (child.nodeType === Node.TEXT_NODE) {
          const text = squash(child.nodeValue ?? "");
          if (!text) continue;
          const id = `t${textIds++}`;
          nodes.push({ nodeId: id, parentId: parentNode.nodeId, role: { value: "StaticText" }, name: { value: text } });
          parentNode.childIds!.push(id);
          count++;
          continue;
        }
        if (child.nodeType !== Node.ELEMENT_NODE) continue;
        const el = child as Element;
        if (el.localName === "slot") {
          for (const assigned of (el as HTMLSlotElement).assignedNodes({ flatten: true })) {
            if (assigned.nodeType === Node.ELEMENT_NODE) visitElement(assigned as Element, parentNode);
          }
          if ((el as HTMLSlotElement).assignedNodes().length === 0) visitChildren(el, parentNode);
          continue;
        }
        visitElement(el, parentNode);
      }
    };

    const visitElement = (el: Element, parentNode: AXNode) => {
      if (SKIP_TAGS.has(el.localName) || el.hasAttribute(OVERLAY_HOST_ATTRIBUTE)) return;
      if (!isVisible(el)) return;
      const role = roleOf(el);
      if (role === null) return;
      count++;
      const id = idOf(el);
      const node: AXNode = {
        nodeId: `n${id}`,
        parentId: parentNode.nodeId,
        backendDOMNodeId: id,
        role: { value: role },
        name: { value: nameOf(el, role) },
        properties: propsOf(el, role, focused),
        childIds: [],
      };
      const value = valueOf(el, role);
      if (value !== undefined) node.value = { value };
      nodes.push(node);
      parentNode.childIds!.push(node.nodeId);
      if (INTERACTIVE_ROLES.has(role) || isFocusable(el)) {
        const r = topRect(el);
        boxes.push([id, r]);
      }

      if (role === "Iframe") {
        let inner: Document | null = null;
        try {
          inner = (el as HTMLIFrameElement).contentDocument;
        } catch {
          inner = null;
        }
        if (inner?.documentElement && framesLeft > 0) {
          framesLeft--;
          frames.push([id, buildFrame(inner)]);
        } else if (inner?.documentElement) {
          frames.push([id, `frame not expanded: more than ${MAX_FRAMES} frames`]);
        }
        return;
      }
      if (el.localName === "select" && role === "combobox") {
        // Like Chrome: a MenuListPopup child holding the options (rendered inline).
        const popup: AXNode = { nodeId: `p${id}`, parentId: node.nodeId, role: { value: "MenuListPopup" }, childIds: [] };
        nodes.push(popup);
        node.childIds!.push(popup.nodeId);
        for (const opt of Array.from((el as HTMLSelectElement).options)) {
          const oid = idOf(opt);
          nodes.push({ nodeId: `n${oid}`, parentId: popup.nodeId, backendDOMNodeId: oid, role: { value: "option" }, name: { value: squash(opt.label) } });
          popup.childIds!.push(`n${oid}`);
        }
        return;
      }
      // Controls whose content is their value or name: no children.
      if (["input", "textarea", "img", "svg", "progress", "meter"].includes(el.localName)) return;
      if (el.localName === "select") {
        for (const opt of Array.from((el as HTMLSelectElement).options)) visitElement(opt, node);
        return;
      }
      visitChildren(el, node);
    };

    const html = doc.documentElement;
    if (html) {
      for (const child of Array.from(html.children)) {
        if (child.localName === "body") visitChildren(child, root);
        else if (child.localName !== "head") visitElement(child, root);
      }
    }
    return { nodes, frames };
  };

  const frame = buildFrame(document);
  return { token: registry.token, url: location.href, title: document.title, frame, boxes, viewport: viewport() };
}

/** The token of this document's registry (a different one means the page navigated). */
function token(): string {
  return registry.token;
}

/** Centre point and field info of a ref's element, scrolled into view first unless scroll is false. */
function refBox(id: number, tok: string, scroll: boolean): { box: Box; viewport: { width: number; height: number } } {
  const el = element(id, tok);
  if (scroll) {
    const b = topRect(el);
    const vp = viewport();
    const inView = b.x >= 0 && b.y >= 0 && b.x + b.width <= vp.width && b.y + b.height <= vp.height;
    if (!inView) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  }
  if (!isVisible(el)) fail("stale", "the element is not rendered any more (hidden?)");
  return { box: topRect(el), viewport: viewport() };
}

// --- Hit testing ----------------------------------------------------------------------

function isOverlay(el: Element): boolean {
  return el.closest(`[${OVERLAY_HOST_ATTRIBUTE}]`) !== null;
}

/** The element at a top-level viewport point (CSS px), through open shadow roots and same-origin frames. */
function hit(x: number, y: number): { el: Element; cx: number; cy: number } {
  let doc: Document = document;
  let cx = x;
  let cy = y;
  for (let depth = 0; depth < 20; depth++) {
    const list = doc.elementsFromPoint(cx, cy);
    const found = list.find((e) => !isOverlay(e));
    if (!found) fail("invalid", `nothing at (${Math.round(x)}, ${Math.round(y)}) in the page`);
    let el: Element = found;
    for (let i = 0; i < 20; i++) {
      const root: ShadowRoot | null = (el as HTMLElement).shadowRoot;
      if (!root) break;
      const inner: Element | null = root.elementFromPoint(cx, cy);
      if (!inner || inner === el) break;
      el = inner;
    }
    if (el.localName === "iframe" || el.localName === "frame") {
      let inner: Document | null = null;
      try {
        inner = (el as HTMLIFrameElement).contentDocument;
      } catch {
        inner = null;
      }
      if (inner?.documentElement) {
        const r = el.getBoundingClientRect();
        const style = doc.defaultView?.getComputedStyle(el);
        cx -= r.left + (el as HTMLElement).clientLeft + parseFloat(style?.paddingLeft ?? "0");
        cy -= r.top + (el as HTMLElement).clientTop + parseFloat(style?.paddingTop ?? "0");
        doc = inner;
        continue;
      }
    }
    return { el, cx, cy };
  }
  fail("invalid", "frames nested too deep");
}

// --- Events -------------------------------------------------------------------------

function modInit(mask: number) {
  return { ctrlKey: !!(mask & MOD.Ctrl), shiftKey: !!(mask & MOD.Shift), altKey: !!(mask & MOD.Alt), metaKey: !!(mask & MOD.Meta) };
}

function mouseInit(target: Element, cx: number, cy: number, mask: number, extra: MouseEventInit = {}): MouseEventInit {
  const view = target.ownerDocument.defaultView;
  return {
    bubbles: true,
    cancelable: true,
    composed: true,
    view,
    clientX: cx,
    clientY: cy,
    screenX: cx + (view?.screenX ?? 0),
    screenY: cy + (view?.screenY ?? 0),
    ...modInit(mask),
    ...extra,
  };
}

function fireMouse(target: Element, type: string, cx: number, cy: number, mask: number, extra: MouseEventInit = {}): boolean {
  const init = mouseInit(target, cx, cy, mask, extra);
  const bubbles = !(type === "mouseenter" || type === "mouseleave");
  return target.dispatchEvent(new MouseEvent(type, { ...init, bubbles, cancelable: bubbles && type !== "mousemove" ? true : init.cancelable }));
}

function firePointer(target: Element, type: string, cx: number, cy: number, mask: number, extra: PointerEventInit = {}): boolean {
  if (typeof PointerEvent !== "function") return true;
  const bubbles = !(type === "pointerenter" || type === "pointerleave");
  return target.dispatchEvent(
    new PointerEvent(type, {
      ...mouseInit(target, cx, cy, mask, extra),
      bubbles,
      cancelable: bubbles,
      pointerId: 1,
      pointerType: "mouse",
      isPrimary: true,
      width: 1,
      height: 1,
      ...extra,
    }),
  );
}

/** Move the (virtual) mouse onto target: out/leave on the old element, over/enter/move on the new one. */
function hoverTo(target: Element, cx: number, cy: number, mask: number, buttons = 0): void {
  const prev = registry.hover?.deref();
  if (prev !== target) {
    if (prev && prev.isConnected) {
      firePointer(prev, "pointerout", cx, cy, mask, { buttons, relatedTarget: target });
      firePointer(prev, "pointerleave", cx, cy, mask, { buttons, relatedTarget: target });
      fireMouse(prev, "mouseout", cx, cy, mask, { buttons, relatedTarget: target });
      fireMouse(prev, "mouseleave", cx, cy, mask, { buttons, relatedTarget: target });
    }
    firePointer(target, "pointerover", cx, cy, mask, { buttons, relatedTarget: prev ?? null });
    firePointer(target, "pointerenter", cx, cy, mask, { buttons, relatedTarget: prev ?? null });
    fireMouse(target, "mouseover", cx, cy, mask, { buttons, relatedTarget: prev ?? null });
    fireMouse(target, "mouseenter", cx, cy, mask, { buttons, relatedTarget: prev ?? null });
    registry.hover = new WeakRef(target);
  }
  firePointer(target, "pointermove", cx, cy, mask, { buttons });
  fireMouse(target, "mousemove", cx, cy, mask, { buttons });
}

function focusFor(target: Element): void {
  const focusable = target.closest(NATIVE_FOCUSABLE + ", [tabindex], [contenteditable]:not([contenteditable=false])") as HTMLElement | null;
  if (focusable && !(focusable as HTMLButtonElement).disabled) {
    focusable.focus({ preventScroll: true });
  } else {
    const active = deepActive() as HTMLElement | null;
    if (active && active !== document.body && typeof active.blur === "function") active.blur();
  }
}

function fileInputFor(el: Element): HTMLInputElement | null {
  const input = el.closest("input") as HTMLInputElement | null;
  if (input?.type === "file") return input;
  const label = el.closest("label") as HTMLLabelElement | null;
  const control = label?.control as HTMLInputElement | null | undefined;
  return control?.type === "file" ? control : null;
}

function untrustedFile(): never {
  fail(
    "untrusted",
    "this opens a file chooser, which synthetic input (Firefox) can't do: ask the user to pick the file, " +
      'or run this step in Chrome (browser: "chrome") or with Firefox in trusted mode',
  );
}

function notesFor(el: Element): string | undefined {
  if (el.localName === "canvas") {
    return "the target is a <canvas>: canvas apps often ignore synthetic (isTrusted=false) events; if nothing changed, use Chrome or Firefox trusted mode";
  }
  if (el.closest("select")) return "a native <select> doesn't open on synthetic clicks; use form_input to pick an option";
  return undefined;
}

function click(p: ClickIn): PointOut {
  const { el: target, cx, cy } = hit(p.x, p.y);
  if (fileInputFor(target)) untrustedFile();
  const button = BUTTON[p.button];
  const bits = BUTTONS[p.button];
  hoverTo(target, cx, cy, p.modifierMask);
  for (let n = 1; n <= p.clickCount; n++) {
    const down = firePointer(target, "pointerdown", cx, cy, p.modifierMask, { button, buttons: bits, detail: n } as PointerEventInit);
    const mdown = down ? fireMouse(target, "mousedown", cx, cy, p.modifierMask, { button, buttons: bits, detail: n }) : false;
    if (n === 1 && mdown) focusFor(target);
    firePointer(target, "pointerup", cx, cy, p.modifierMask, { button, buttons: 0, detail: n } as PointerEventInit);
    fireMouse(target, "mouseup", cx, cy, p.modifierMask, { button, buttons: 0, detail: n });
    if (p.button === "left") {
      // A dispatched click runs activation behaviour (links, checkboxes, submit buttons, labels).
      try {
        fireMouse(target, "click", cx, cy, p.modifierMask, { button, buttons: 0, detail: n });
      } catch {
        (target as HTMLElement).click?.();
      }
      if (n === 2) fireMouse(target, "dblclick", cx, cy, p.modifierMask, { button, buttons: 0, detail: 2 });
    } else if (p.button === "middle") {
      fireMouse(target, "auxclick", cx, cy, p.modifierMask, { button, buttons: 0, detail: n });
    } else {
      fireMouse(target, "contextmenu", cx, cy, p.modifierMask, { button, buttons: 0, detail: n });
    }
  }
  return { x: p.x, y: p.y, ...(notesFor(target) ? { note: notesFor(target) } : {}) };
}

function mouseMove(x: number, y: number): PointOut {
  const { el, cx, cy } = hit(x, y);
  hoverTo(el, cx, cy, 0);
  return { x, y };
}

function canScroll(el: Element, dx: number, dy: number): boolean {
  const style = el.ownerDocument.defaultView?.getComputedStyle(el);
  if (!style) return false;
  const yOk = dy !== 0 && /(auto|scroll|overlay)/.test(style.overflowY) && el.scrollHeight > el.clientHeight;
  const xOk = dx !== 0 && /(auto|scroll|overlay)/.test(style.overflowX) && el.scrollWidth > el.clientWidth;
  if (!yOk && !xOk) return false;
  if (dy > 0 && yOk && el.scrollTop + el.clientHeight < el.scrollHeight - 1) return true;
  if (dy < 0 && yOk && el.scrollTop > 0) return true;
  if (dx > 0 && xOk && el.scrollLeft + el.clientWidth < el.scrollWidth - 1) return true;
  if (dx < 0 && xOk && el.scrollLeft > 0) return true;
  return false;
}

function scroll(x: number, y: number, dx: number, dy: number): PointOut {
  const { el, cx, cy } = hit(x, y);
  hoverTo(el, cx, cy, 0);
  const wheel = new WheelEvent("wheel", { ...mouseInit(el, cx, cy, 0), deltaX: dx, deltaY: dy, deltaMode: 0 });
  if (!el.dispatchEvent(wheel)) return { x, y };
  // The default action: scroll the nearest scrollable ancestor (crossing into parent frames), else the window.
  let node: Element | null = el;
  while (node) {
    if (node !== node.ownerDocument.documentElement && node !== node.ownerDocument.body && canScroll(node, dx, dy)) {
      node.scrollBy({ left: dx, top: dy, behavior: "instant" });
      return { x, y };
    }
    const parent: Element | null = node.parentElement ?? ((node.getRootNode() as ShadowRoot).host ?? null);
    if (parent) {
      node = parent;
      continue;
    }
    const win: Window | null = node.ownerDocument.defaultView;
    const before = win ? [win.scrollX, win.scrollY] : [0, 0];
    win?.scrollBy({ left: dx, top: dy, behavior: "instant" });
    if (win && (win.scrollX !== before[0] || win.scrollY !== before[1])) return { x, y };
    let fe: Element | null = null;
    try {
      fe = win?.frameElement ?? null;
    } catch {
      fe = null;
    }
    node = fe;
  }
  return { x, y };
}

function drag(from: { x: number; y: number }, to: { x: number; y: number }, steps: number): PointOut {
  const start = hit(from.x, from.y);
  const source = start.el;
  hoverTo(source, start.cx, start.cy, 0);
  firePointer(source, "pointerdown", start.cx, start.cy, 0, { button: 0, buttons: 1 });
  fireMouse(source, "mousedown", start.cx, start.cy, 0, { button: 0, buttons: 1, detail: 1 });
  const draggable = (source.closest('[draggable="true"]') ?? (source.closest("a[href], img") as Element | null)) as HTMLElement | null;
  let data: DataTransfer | null = null;
  let dragging = false;
  if (draggable) {
    data = new DataTransfer();
    const init = (t: Element, cx: number, cy: number): DragEventInit => ({ ...mouseInit(t, cx, cy, 0), dataTransfer: data });
    dragging = draggable.dispatchEvent(new DragEvent("dragstart", { ...init(draggable, start.cx, start.cy), buttons: 1 }));
    let over: Element | null = null;
    let dropAllowed = false;
    let last = start;
    for (let i = 1; i <= steps && dragging; i++) {
      const at = hit(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
      last = at;
      draggable.dispatchEvent(new DragEvent("drag", init(draggable, at.cx, at.cy)));
      if (at.el !== over) {
        if (over) over.dispatchEvent(new DragEvent("dragleave", init(over, at.cx, at.cy)));
        at.el.dispatchEvent(new DragEvent("dragenter", init(at.el, at.cx, at.cy)));
        over = at.el;
      }
      // dragover cancelled = the target accepts the drop.
      dropAllowed = !at.el.dispatchEvent(new DragEvent("dragover", init(at.el, at.cx, at.cy)));
    }
    if (dragging) {
      if (over && dropAllowed) over.dispatchEvent(new DragEvent("drop", init(over, last.cx, last.cy)));
      else if (over) over.dispatchEvent(new DragEvent("dragleave", init(over, last.cx, last.cy)));
      draggable.dispatchEvent(new DragEvent("dragend", init(draggable, last.cx, last.cy)));
    }
  }
  if (!dragging) {
    for (let i = 1; i <= steps; i++) {
      const at = hit(from.x + ((to.x - from.x) * i) / steps, from.y + ((to.y - from.y) * i) / steps);
      hoverTo(at.el, at.cx, at.cy, 0, 1);
    }
  }
  const end = hit(to.x, to.y);
  registry.hover = new WeakRef(end.el);
  firePointer(end.el, "pointerup", end.cx, end.cy, 0, { button: 0, buttons: 0 });
  fireMouse(end.el, "mouseup", end.cx, end.cy, 0, { button: 0, buttons: 0, detail: 1 });
  if (!dragging && end.el === source) fireMouse(source, "click", end.cx, end.cy, 0, { button: 0, detail: 1 });
  return { x: to.x, y: to.y };
}

// --- Text and keys --------------------------------------------------------------------

const TEXT_TYPES = new Set(["text", "search", "url", "tel", "email", "password", "number", ""]);

type TextField = HTMLInputElement | HTMLTextAreaElement;

function textField(el: Element | null): TextField | null {
  if (!el) return null;
  if (el.localName === "textarea") return el as HTMLTextAreaElement;
  if (el.localName === "input" && TEXT_TYPES.has((el as HTMLInputElement).type)) return el as HTMLInputElement;
  return null;
}

function editableHost(el: Element | null): HTMLElement | null {
  return el && (el as HTMLElement).isContentEditable ? (el as HTMLElement) : null;
}

/** Throws sensitive when el is a password, card or one-time-code field. */
function assertNotSensitive(el: Element | null): void {
  if (!el) return;
  const reason = sensitiveFieldReason({ tag: el.localName, type: el.getAttribute("type"), autocomplete: el.getAttribute("autocomplete") });
  if (reason) fail("sensitive", reason);
}

/** Set a text field's value the way the browser would (frameworks that wrap `value` see the change). */
function setFieldValue(field: TextField, value: string): void {
  const proto = field.localName === "textarea" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  if (setter) setter.call(field, value);
  else field.value = value;
}

function selection(field: TextField): [number, number] | null {
  try {
    const s = field.selectionStart;
    const e = field.selectionEnd;
    return s === null || e === null ? null : [s, e];
  } catch {
    return null;
  }
}

function inputEvent(target: Element, type: "beforeinput" | "input", inputType: string, data: string | null): boolean {
  return target.dispatchEvent(
    new InputEvent(type, { bubbles: true, cancelable: type === "beforeinput", composed: true, inputType, data }),
  );
}

/** Insert text into a text field at the selection: beforeinput, value, input, change. */
function insertIntoField(field: TextField, text: string, inputType = "insertText"): void {
  if (field.disabled) fail("invalid", "the focused field is disabled");
  if (field.readOnly) fail("invalid", "the focused field is read-only");
  if (field.localName === "input") text = text.replace(/[\r\n]+/g, " ");
  if (!inputEvent(field, "beforeinput", inputType, text)) return;
  const current = field.value;
  const sel = selection(field) ?? [current.length, current.length];
  let insert = text;
  const max = field.maxLength;
  if (max >= 0) insert = insert.slice(0, Math.max(0, max - (current.length - (sel[1] - sel[0]))));
  setFieldValue(field, current.slice(0, sel[0]) + insert + current.slice(sel[1]));
  try {
    field.setSelectionRange(sel[0] + insert.length, sel[0] + insert.length);
  } catch {
    // email / number inputs have no selection API.
  }
  inputEvent(field, "input", inputType, insert);
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

function deleteInField(field: TextField, forward: boolean): void {
  if (field.disabled || field.readOnly) return;
  const inputType = forward ? "deleteContentForward" : "deleteContentBackward";
  const current = field.value;
  let [s, e] = selection(field) ?? [current.length, current.length];
  if (s === e) {
    if (forward) e = Math.min(current.length, e + 1);
    else s = Math.max(0, s - 1);
  }
  if (s === e) return;
  if (!inputEvent(field, "beforeinput", inputType, null)) return;
  setFieldValue(field, current.slice(0, s) + current.slice(e));
  try {
    field.setSelectionRange(s, s);
  } catch {
    // no selection API
  }
  inputEvent(field, "input", inputType, null);
  field.dispatchEvent(new Event("change", { bubbles: true }));
}

function insertIntoEditable(host: HTMLElement, text: string): void {
  const doc = host.ownerDocument;
  // execCommand fires beforeinput/input itself and keeps the editor's undo stack.
  let done = false;
  try {
    done = doc.execCommand("insertText", false, text);
  } catch {
    done = false;
  }
  if (done) return;
  if (!inputEvent(host, "beforeinput", "insertText", text)) return;
  const sel = doc.getSelection();
  const node = doc.createTextNode(text);
  if (sel && sel.rangeCount > 0 && host.contains(sel.getRangeAt(0).startContainer)) {
    const range = sel.getRangeAt(0);
    range.deleteContents();
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  } else {
    host.appendChild(node);
  }
  inputEvent(host, "input", "insertText", text);
}

/** The focused element, for the sensitive-field check. */
function focusedField(): { tag: string; type: string | null; autocomplete: string | null } | null {
  const el = deepActive();
  if (!el || el === document.body) return null;
  return { tag: el.localName, type: el.getAttribute("type"), autocomplete: el.getAttribute("autocomplete") };
}

function typeText(text: string): { typed: boolean } {
  if (text.length > MAX_TEXT_LENGTH) fail("invalid", "text is too long");
  const el = deepActive();
  assertNotSensitive(el);
  if (el?.localName === "input" && (el as HTMLInputElement).type === "file") untrustedFile();
  const field = textField(el);
  if (field) {
    insertIntoField(field, text);
    return { typed: true };
  }
  const host = editableHost(el);
  if (host) {
    insertIntoEditable(host, text);
    return { typed: true };
  }
  fail(
    "invalid",
    "nothing editable is focused: pass ref (a text field from read_page) or click the field first",
  );
}

function tabbables(doc: Document): HTMLElement[] {
  const all = Array.from(doc.querySelectorAll<HTMLElement>(NATIVE_FOCUSABLE + ", [tabindex], [contenteditable]"));
  return all.filter((el) => el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && isVisible(el) && !isOverlay(el));
}

function moveFocus(from: Element | null, back: boolean): void {
  const doc = from?.ownerDocument ?? document;
  const list = tabbables(doc);
  if (list.length === 0) return;
  const i = from ? list.indexOf(from as HTMLElement) : -1;
  const next = back ? list[i <= 0 ? list.length - 1 : i - 1] : list[i < 0 || i >= list.length - 1 ? 0 : i + 1];
  next?.focus();
}

/** Enter in a single-line field: implicit submission (the default button, else requestSubmit). */
function implicitSubmit(field: HTMLInputElement): void {
  const form = field.form;
  if (!form) return;
  const submitter = Array.from(form.elements).find(
    (e) => (e.localName === "button" && ((e as HTMLButtonElement).type || "submit") === "submit") ||
      (e.localName === "input" && ["submit", "image"].includes((e as HTMLInputElement).type)),
  ) as HTMLButtonElement | HTMLInputElement | undefined;
  if (submitter) {
    if (!submitter.disabled) submitter.click();
    return;
  }
  form.requestSubmit();
}

function keyEvent(target: Element, type: string, def: KeyDef, mask: number, extra: KeyboardEventInit = {}): boolean {
  return target.dispatchEvent(
    new KeyboardEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: target.ownerDocument.defaultView,
      key: def.key,
      code: def.code,
      location: def.location ?? 0,
      ...modInit(mask),
      // Gecko still honours the legacy keyCode/charCode init members.
      keyCode: type === "keypress" ? 0 : def.windowsVirtualKeyCode,
      charCode: type === "keypress" ? (def.text ?? "").charCodeAt(0) : 0,
      ...extra,
    } as KeyboardEventInit),
  );
}

/** What a key does when the page doesn't cancel it. */
function keyDefault(target: Element, def: KeyDef, mask: number): void {
  const field = textField(target);
  const host = editableHost(target);
  const shortcut = (mask & (MOD.Ctrl | MOD.Meta | MOD.Alt)) !== 0;
  const win = target.ownerDocument.defaultView ?? window;
  if (shortcut) {
    if (def.code === "KeyA" && (mask & (MOD.Ctrl | MOD.Meta))) {
      if (field) field.select();
      else target.ownerDocument.execCommand("selectAll");
    }
    return;
  }
  switch (def.key) {
    case "Enter":
      if (field?.localName === "input") implicitSubmit(field as HTMLInputElement);
      else if (field) insertIntoField(field, "\n", "insertLineBreak");
      else if (host) target.ownerDocument.execCommand("insertParagraph");
      else if (target.matches("a[href], button, summary, input[type=button], input[type=submit], input[type=reset], [role=button], [role=link]")) {
        (target as HTMLElement).click();
      }
      return;
    case "Backspace":
    case "Delete":
      if (field) deleteInField(field, def.key === "Delete");
      else if (host) target.ownerDocument.execCommand(def.key === "Delete" ? "forwardDelete" : "delete");
      return;
    case "Tab":
      moveFocus(target === target.ownerDocument.body ? null : target, (mask & MOD.Shift) !== 0);
      return;
    case "ArrowLeft":
    case "ArrowRight":
    case "Home":
    case "End":
      if (field) {
        const sel = selection(field);
        if (sel) {
          const len = field.value.length;
          const back = def.key === "Home" || def.key === "ArrowLeft";
          const pos =
            def.key === "Home" ? 0 : def.key === "End" ? len : Math.max(0, Math.min(len, back ? sel[0] - 1 : sel[1] + 1));
          if (mask & MOD.Shift) {
            // Extend the selection from its other end.
            if (back) field.setSelectionRange(Math.min(pos, sel[1]), sel[1], "backward");
            else field.setSelectionRange(sel[0], Math.max(pos, sel[0]), "forward");
          } else if (sel[0] !== sel[1] && (def.key === "ArrowLeft" || def.key === "ArrowRight")) {
            const edge = back ? sel[0] : sel[1];
            field.setSelectionRange(edge, edge);
          } else {
            field.setSelectionRange(pos, pos);
          }
        }
        return;
      }
      if (!host && (def.key === "Home" || def.key === "End")) win.scrollTo({ top: def.key === "Home" ? 0 : target.ownerDocument.documentElement.scrollHeight, behavior: "instant" });
      return;
    case "ArrowDown":
    case "ArrowUp":
    case "PageDown":
    case "PageUp": {
      if (field || host || target.closest("select")) return;
      const page = win.innerHeight * 0.9;
      const dy = def.key === "ArrowDown" ? 40 : def.key === "ArrowUp" ? -40 : def.key === "PageDown" ? page : -page;
      win.scrollBy({ top: dy, behavior: "instant" });
      return;
    }
    default:
      return;
  }
}

function pressKeys(combos: KeyComboIn[]): { keys: number } {
  for (const combo of combos) {
    let held = 0;
    const target = () => deepActive() ?? document.body;
    const bit = (d: KeyDef) => (d.key === "Alt" ? MOD.Alt : d.key === "Control" ? MOD.Ctrl : d.key === "Meta" ? MOD.Meta : MOD.Shift);
    for (const m of combo.modifiers) {
      held |= bit(m);
      keyEvent(target(), "keydown", m, held);
    }
    const key = combo.key;
    if (key) {
      const t = target();
      const shortcut = (held & (MOD.Ctrl | MOD.Alt | MOD.Meta)) !== 0;
      const text = shortcut || key.text === undefined || key.text === "\r" ? undefined : key.text;
      if (text !== undefined) assertNotSensitive(t);
      let proceed = keyEvent(t, "keydown", key, held);
      if (proceed && text !== undefined) proceed = keyEvent(t, "keypress", key, held);
      if (proceed) {
        const field = textField(t);
        const host = editableHost(t);
        if (text !== undefined && (field || host)) {
          if (field) insertIntoField(field, text);
          else insertIntoEditable(host!, text);
        } else if (key.key === " " && !field && !host) {
          // Space activates buttons, checkboxes and radios (on keyup in browsers; close enough).
          if (t.matches("button, input[type=checkbox], input[type=radio], input[type=button], input[type=submit], summary, [role=button], [role=checkbox]")) {
            (t as HTMLElement).click();
          } else {
            (t.ownerDocument.defaultView ?? window).scrollBy({ top: window.innerHeight * 0.9, behavior: "instant" });
          }
        } else {
          keyDefault(t, key, held);
        }
      }
      keyEvent(target(), "keyup", key, held);
    }
    for (const m of [...combo.modifiers].reverse()) {
      held &= ~bit(m);
      keyEvent(target(), "keyup", m, held);
    }
  }
  return { keys: combos.length };
}

// --- form_input ---------------------------------------------------------------------

function formInput(id: number, tok: string, value: string | number | boolean | string[]): { value?: string | string[]; checked?: boolean } {
  const el = element(id, tok);
  assertNotSensitive(el);
  const describe = () => `<${el.localName}${(el as HTMLInputElement).type ? ` type=${(el as HTMLInputElement).type}` : ""}>`;
  if ((el as HTMLInputElement).disabled) fail("invalid", `${describe()} is disabled`);
  const fire = () => {
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  if (el.localName === "select") {
    const s = el as HTMLSelectElement;
    const opts = Array.from(s.options);
    const wanted = (Array.isArray(value) ? value : [value]).map(String);
    if (!s.multiple && wanted.length !== 1) fail("invalid", "this select takes a single value");
    const norm = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();
    const chosen = wanted.map((w) => {
      const o = opts.find((o) => o.value === w) ?? opts.find((o) => norm(o.label) === norm(w));
      if (!o) fail("invalid", `no option "${w}"; options: ${opts.map((o) => JSON.stringify(o.label)).join(", ")}`);
      return o;
    });
    for (const o of opts) o.selected = chosen.includes(o);
    fire();
    return { value: s.multiple ? chosen.map((o) => o.value) : s.value };
  }
  const input = el as HTMLInputElement;
  if (el.localName === "input" && input.type === "file") untrustedFile();
  if (el.localName === "input" && (input.type === "checkbox" || input.type === "radio")) {
    let on: boolean;
    if (typeof value === "boolean") on = value;
    else if (/^(true|on|checked|yes|1)$/i.test(String(value))) on = true;
    else if (/^(false|off|unchecked|no|0)$/i.test(String(value))) on = false;
    else fail("invalid", `use true or false for a ${input.type}`);
    if (input.type === "radio" && !on) fail("invalid", "a radio button can't be unchecked; set another radio in its group");
    if (input.checked !== on) input.click();
    return { checked: input.checked };
  }
  if (el.localName === "textarea" || el.localName === "input") {
    const field = el as TextField;
    if (field.readOnly) fail("invalid", `${describe()} is read-only`);
    setFieldValue(field, String(value));
    fire();
    return { value: field.value };
  }
  fail("invalid", `form_input works on select, checkbox, radio, input and textarea elements, not ${describe()}; use click or type instead`);
}

// --- Dialogs ------------------------------------------------------------------------

/** Dialogs the MAIN-world patch reported since the last call. */
function takeDialogs(): DialogRecord[] {
  return registry.dialogs.splice(0);
}

/** Whether a click at this viewport point would open a file chooser (checked before trusted clicks). */
function fileChooserAt(x: number, y: number): boolean {
  return fileInputFor(hit(x, y).el) !== null;
}

const api = {
  fileChooserAt,
  snapshot,
  token,
  refBox,
  click,
  mouseMove,
  scroll,
  drag,
  typeText,
  pressKeys,
  focusedField,
  formInput,
  takeDialogs,
};

export type DomAgent = typeof api;

// Injected again on every call that finds no agent; once per document is enough
// (a second copy would start a new registry and make every ref stale).
const scope = globalThis as unknown as { __hermesDom?: DomAgent };
if (!scope.__hermesDom) {
  scope.__hermesDom = api;
  window.addEventListener(DIALOG_EVENT, (ev) => {
    try {
      const raw = (ev as CustomEvent).detail;
      const info = JSON.parse(typeof raw === "string" ? raw : "null") as DialogRecord | null;
      if (info && typeof info.type === "string") registry.dialogs.push(info);
    } catch {
      // Not ours.
    }
  });
}
