// Page reading over CDP: read_page (accessibility snapshot with element refs),
// find, get_text and form_input, plus resolving a ref to a point for the
// input tools. Refs live per tab and belong to the document they were read
// from; after a navigation they fail with stale_ref until the next read_page.
import {
  DEFAULT_READ_MAX_CHARS,
  ErrorCodes,
  MAX_READ_MAX_CHARS,
  MethodError,
  OVERLAY_HOST_ATTRIBUTE,
  sensitiveFieldReason,
  type FindParams,
  type FindResult,
  type FormInputParams,
  type FormInputResult,
  type GetTextParams,
  type GetTextResult,
  type ReadPageFilter,
  type ReadPageParams,
  type ReadPageResult,
} from "@hermes-chrome-control/shared";
import {
  boxCandidates,
  buildSnapshot,
  findNodes,
  renderSnapshot,
  type AXNode,
  type Box,
  type FrameInput,
  type RefTarget,
  type Snapshot,
} from "./ax-tree.js";
import type { DebuggerSessions } from "./debugger.js";
import { sensitiveFieldError, type TabResolver } from "./input.js";

interface FrameTreeNode {
  frame: { id: string; loaderId: string; url: string; name?: string };
  childFrames?: FrameTreeNode[];
}

interface BoxModel {
  model: { border: number[] };
}

/** The subset of CDP's DOM.Node used here. */
interface DomNode {
  backendNodeId: number;
  nodeName: string;
  /** Flat name/value list. */
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

function hasAttribute(node: DomNode, name: string): boolean {
  const attrs = node.attributes ?? [];
  for (let i = 0; i < attrs.length; i += 2) if (attrs[i] === name) return true;
  return false;
}

interface TabSnapshot {
  snapshot: Snapshot;
  /** Main frame loaderId when read; a different one means the tab navigated. */
  loaderId: string;
  url: string;
}

/** Frames beyond this many are reported as not expanded. */
const MAX_FRAMES = 30;
/** Interactive nodes measured per read; beyond this they are kept unmeasured. */
const MAX_BOXES = 3000;
const BOX_CONCURRENCY = 25;
const MAX_FIND_LIMIT = 100;

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

function stale(message: string): MethodError {
  return new MethodError(ErrorCodes.StaleRef, message);
}

function quadBox(quad: number[]): Box {
  const xs = [quad[0]!, quad[2]!, quad[4]!, quad[6]!];
  const ys = [quad[1]!, quad[3]!, quad[5]!, quad[7]!];
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function maxChars(value: unknown): number {
  if (value === undefined) return DEFAULT_READ_MAX_CHARS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 100 || value > MAX_READ_MAX_CHARS) {
    throw invalid(`max_chars must be an integer from 100 to ${MAX_READ_MAX_CHARS}`);
  }
  return value;
}

const round2 = (v: number) => Math.round(v * 100) / 100;

/** Runs in the page with `this` = the element; sets a form control's value. */
const FORM_INPUT_FUNCTION = `function (value) {
  const el = this;
  const describe = () => "<" + el.tagName.toLowerCase() + (el.type ? " type=" + el.type : "") + ">";
  if (!(el instanceof Element)) throw new Error("the ref is not an element");
  if (el.disabled) throw new Error(describe() + " is disabled");
  const fire = () => {
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  };
  if (el.tagName === "SELECT") {
    const opts = Array.from(el.options);
    const wanted = (Array.isArray(value) ? value : [value]).map(String);
    if (!el.multiple && wanted.length !== 1) throw new Error("this select takes a single value");
    const norm = (s) => s.replace(/\\s+/g, " ").trim().toLowerCase();
    const chosen = wanted.map((w) => {
      const o = opts.find((o) => o.value === w) || opts.find((o) => norm(o.label) === norm(w));
      if (!o) throw new Error('no option "' + w + '"; options: ' + opts.map((o) => JSON.stringify(o.label)).join(", "));
      return o;
    });
    for (const o of opts) o.selected = chosen.includes(o);
    fire();
    return { value: el.multiple ? chosen.map((o) => o.value) : el.value };
  }
  if (el.tagName === "INPUT" && (el.type === "checkbox" || el.type === "radio")) {
    let on;
    if (typeof value === "boolean") on = value;
    else if (/^(true|on|checked|yes|1)$/i.test(String(value))) on = true;
    else if (/^(false|off|unchecked|no|0)$/i.test(String(value))) on = false;
    else throw new Error("use true or false for a " + el.type);
    if (el.type === "radio" && !on) throw new Error("a radio button can't be unchecked; set another radio in its group");
    // click() toggles and fires click, input and change like a user click.
    if (el.checked !== on) el.click();
    return { checked: el.checked };
  }
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    if (el.readOnly) throw new Error(describe() + " is read-only");
    // The prototype setter, so frameworks that wrap the value property see the change.
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value").set.call(el, String(value));
    fire();
    return { value: el.value };
  }
  throw new Error("form_input works on select, checkbox, radio, input and textarea elements, not " + describe() +
    "; use click or type instead");
}`;

/**
 * Runs in the page (it is serialised, so it must stay self-contained):
 * returns the main readable text. Shared by Chrome (Runtime.evaluate) and
 * Firefox (scripting.executeScript).
 */
export function readPageText(): { title: string; url: string; source: string; text: string } {
  const clean = (t: string) =>
    t
      .split("\n")
      .map((l) => l.replace(/[ \t\u00a0]+/g, " ").trim())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  const body = document.body ? clean(document.body.innerText) : "";
  const candidates = Array.from(document.querySelectorAll<HTMLElement>("main, [role=main], article"));
  let main = "";
  for (const el of candidates) {
    const t = clean(el.innerText || "");
    if (t.length > main.length) main = t;
  }
  // Prefer the main region unless it holds only a sliver of the page.
  const useMain = main.length > 0 && main.length >= body.length * 0.3;
  return { title: document.title, url: location.href, source: useMain ? "main" : "body", text: useMain ? main : body };
}

const GET_TEXT_EXPRESSION = `(${readPageText.toString()})()`;

/** Validate get_text params: the character limit. */
export function getTextLimit(params: GetTextParams): number {
  return maxChars(params.maxChars);
}

/** The get_text result for what readPageText returned. */
export function getTextResult(
  tabId: number,
  value: { title: string; url: string; source: string; text: string },
  limit: number,
): GetTextResult {
  const { title, url, source, text } = value;
  const truncated = text.length > limit;
  return {
    tabId,
    url,
    title,
    source,
    text: truncated ? `${text.slice(0, limit)}\n… truncated at ${limit} of ${text.length} chars` : text,
    truncated,
  };
}

export class PageReader {
  private readonly snapshots = new Map<number, TabSnapshot>();

  constructor(
    private readonly tabs: TabResolver,
    private readonly sessions: DebuggerSessions,
  ) {}

  forget(tabId: number): void {
    this.snapshots.delete(tabId);
  }

  private async tabId(params: unknown): Promise<number> {
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    return tab.id!;
  }

  private async frameTree(tabId: number): Promise<FrameTreeNode> {
    const { frameTree } = await this.sessions.send<{ frameTree: FrameTreeNode }>(tabId, "Page.getFrameTree");
    return frameTree;
  }

  private async axNodes(tabId: number, frameId: string): Promise<AXNode[]> {
    const { nodes } = await this.sessions.send<{ nodes: AXNode[] }>(tabId, "Accessibility.getFullAXTree", { frameId });
    return nodes;
  }

  /** The AX trees of a frame and the child frames reachable in this tab's session. */
  private async frameInput(tabId: number, tree: FrameTreeNode, budget: { frames: number }): Promise<FrameInput> {
    const input: FrameInput = { nodes: await this.axNodes(tabId, tree.frame.id), frames: new Map() };
    for (const child of tree.childFrames ?? []) {
      let owner: number;
      try {
        ({ backendNodeId: owner } = await this.sessions.send<{ backendNodeId: number }>(tabId, "DOM.getFrameOwner", {
          frameId: child.frame.id,
        }));
      } catch {
        continue; // No owner element in this frame: nothing to attach it to.
      }
      if (budget.frames <= 0) {
        input.frames!.set(owner, `frame not expanded: more than ${MAX_FRAMES} frames`);
        continue;
      }
      budget.frames--;
      try {
        input.frames!.set(owner, await this.frameInput(tabId, child, budget));
      } catch (err) {
        input.frames!.set(owner, `frame not expanded: ${(err as Error).message}`);
      }
    }
    return input;
  }

  private async box(tabId: number, backendNodeId: number): Promise<Box | null> {
    try {
      const { model } = await this.sessions.send<BoxModel>(tabId, "DOM.getBoxModel", { backendNodeId });
      return quadBox(model.border);
    } catch (err) {
      if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
      return null; // No layout box: not rendered.
    }
  }

  private async boxes(tabId: number, ids: number[]): Promise<Map<number, Box | null>> {
    const out = new Map<number, Box | null>();
    const todo = ids.slice(0, MAX_BOXES);
    for (let i = 0; i < todo.length; i += BOX_CONCURRENCY) {
      const chunk = todo.slice(i, i + BOX_CONCURRENCY);
      const results = await Promise.all(chunk.map((id) => this.box(tabId, id)));
      chunk.forEach((id, j) => out.set(id, results[j]!));
    }
    return out;
  }

  /**
   * backendNodeIds of the Hermes overlay: its host (a child of <html>) and
   * everything under it, closed shadow root included. aria-hidden on the host
   * isn't enough: Chrome can expose the bar's buttons anyway (seen after the
   * user used the bar). Empty when there is no overlay or the DOM can't be read.
   */
  private async overlayNodes(tabId: number): Promise<Set<number>> {
    const ids = new Set<number>();
    try {
      const { root } = await this.sessions.send<{ root: DomNode }>(tabId, "DOM.getDocument", { depth: 2 });
      const html = root.children?.find((c) => c.nodeName === "HTML");
      const hosts = (html?.children ?? []).filter((c) => hasAttribute(c, OVERLAY_HOST_ATTRIBUTE));
      for (const host of hosts) {
        const { node } = await this.sessions.send<{ node: DomNode }>(tabId, "DOM.describeNode", {
          backendNodeId: host.backendNodeId,
          depth: -1,
          pierce: true,
        });
        const visit = (n: DomNode) => {
          ids.add(n.backendNodeId);
          for (const c of n.children ?? []) visit(c);
          for (const r of n.shadowRoots ?? []) visit(r);
        };
        visit(node);
      }
    } catch (err) {
      if (err instanceof MethodError && err.code !== ErrorCodes.Internal) throw err;
    }
    return ids;
  }

  private async viewport(tabId: number): Promise<{ width: number; height: number }> {
    const metrics = await this.sessions.send<{ cssLayoutViewport: { clientWidth: number; clientHeight: number } }>(
      tabId,
      "Page.getLayoutMetrics",
    );
    return { width: metrics.cssLayoutViewport.clientWidth, height: metrics.cssLayoutViewport.clientHeight };
  }

  async read(params: unknown): Promise<ReadPageResult> {
    const p = (params ?? {}) as ReadPageParams;
    const filter: ReadPageFilter = p.filter ?? "all";
    if (filter !== "all" && filter !== "interactive") throw invalid('filter must be "interactive" or "all"');
    const limit = maxChars(p.maxChars);
    const tabId = await this.tabId(p);

    const tree = await this.frameTree(tabId);
    const input = await this.frameInput(tabId, tree, { frames: MAX_FRAMES });
    const exclude = await this.overlayNodes(tabId);
    const boxes = await this.boxes(tabId, boxCandidates(input, exclude));
    const viewport = await this.viewport(tabId);
    const snapshot = buildSnapshot(input, { boxes, viewport, exclude });
    this.snapshots.set(tabId, { snapshot, loaderId: tree.frame.loaderId, url: tree.frame.url });

    const rendered = renderSnapshot(snapshot, { filter, maxChars: limit });
    const root = snapshot.roots.find((r) => r.role === "RootWebArea");
    return {
      tabId,
      url: tree.frame.url,
      title: root?.name ?? "",
      tree: rendered.text,
      refCount: snapshot.refs.size,
      truncated: rendered.truncated,
      framesNotExpanded: snapshot.framesNotExpanded,
    };
  }

  /** The tab's snapshot, failing if there is none or the page navigated since. */
  private async current(tabId: number): Promise<TabSnapshot> {
    const known = this.snapshots.get(tabId);
    if (!known) throw invalid(`no read_page snapshot for tab ${tabId}; call read_page first to get element refs`);
    const tree = await this.frameTree(tabId);
    if (tree.frame.loaderId !== known.loaderId) {
      throw stale(
        `the refs for tab ${tabId} are stale: the page navigated since the last read_page (now ${tree.frame.url}). ` +
          "Call read_page again for fresh refs.",
      );
    }
    return known;
  }

  private async target(tabId: number, ref: unknown): Promise<RefTarget> {
    if (typeof ref !== "string" || !/^e\d+$/.test(ref)) throw invalid('ref must look like "e12" (from read_page or find)');
    const { snapshot } = await this.current(tabId);
    const target = snapshot.refs.get(ref);
    if (!target) {
      const range = snapshot.refs.size ? `e1-e${snapshot.refs.size}` : "none";
      throw invalid(`unknown ref ${ref}; the latest read_page of tab ${tabId} has refs ${range}`);
    }
    return target;
  }

  /** CDP errors about a node that is gone or no longer rendered become stale_ref. */
  private staleNode(err: unknown, ref: string, target: RefTarget): never {
    if (err instanceof MethodError && err.code === ErrorCodes.Internal) {
      const what = `${ref} (${target.role}${target.name ? ` "${target.name}"` : ""})`;
      if (/no node|detached|not found/i.test(err.message)) {
        throw stale(`element ${what} is no longer in the page; call read_page again for fresh refs`);
      }
      if (/box model|layout/i.test(err.message)) {
        throw stale(`element ${what} is not rendered any more (hidden?); call read_page again`);
      }
    }
    throw err;
  }

  /**
   * Viewport point (CSS px) at the centre of a ref's element, scrolled into
   * view first unless scroll is false. The part outside the viewport is ignored.
   */
  async refPoint(tabId: number, ref: unknown, options: { scroll?: boolean } = {}): Promise<{ x: number; y: number }> {
    const target = await this.target(tabId, ref);
    const backendNodeId = target.backendNodeId;
    let box: Box;
    try {
      if (options.scroll !== false) await this.sessions.send(tabId, "DOM.scrollIntoViewIfNeeded", { backendNodeId });
      const { model } = await this.sessions.send<BoxModel>(tabId, "DOM.getBoxModel", { backendNodeId });
      box = quadBox(model.border);
    } catch (err) {
      this.staleNode(err, ref as string, target);
    }
    const viewport = await this.viewport(tabId);
    const left = Math.max(box.x, 0);
    const top = Math.max(box.y, 0);
    const right = Math.min(box.x + box.width, viewport.width);
    const bottom = Math.min(box.y + box.height, viewport.height);
    if (right <= left || bottom <= top) {
      throw invalid(
        `element ${ref as string} is not inside the viewport` +
          (box.width <= 0 || box.height <= 0 ? " (it has no size)" : "") +
          "; scroll to it or call read_page again",
      );
    }
    return { x: round2((left + right) / 2), y: round2((top + bottom) / 2) };
  }

  async find(params: unknown): Promise<FindResult> {
    const p = (params ?? {}) as FindParams;
    if (p.query !== undefined && typeof p.query !== "string") throw invalid("query must be a string");
    if (p.role !== undefined && typeof p.role !== "string") throw invalid("role must be a string");
    if (!p.query?.trim() && !p.role?.trim()) throw invalid("pass a query, a role, or both");
    const limit = p.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FIND_LIMIT) {
      throw invalid(`limit must be an integer from 1 to ${MAX_FIND_LIMIT}`);
    }
    const tabId = await this.tabId(p);
    const { snapshot } = await this.current(tabId);
    const found = findNodes(snapshot, { query: p.query, role: p.role, limit });
    return { tabId, ...found };
  }

  async getText(params: unknown): Promise<GetTextResult> {
    const p = (params ?? {}) as GetTextParams;
    const limit = getTextLimit(p);
    const tabId = await this.tabId(p);
    const { result, exceptionDetails } = await this.sessions.send<{
      result: { value?: { title: string; url: string; source: string; text: string } };
      exceptionDetails?: { text?: string };
    }>(tabId, "Runtime.evaluate", { expression: GET_TEXT_EXPRESSION, returnByValue: true });
    if (exceptionDetails || !result.value) {
      throw new MethodError(ErrorCodes.Internal, `could not read the page text: ${exceptionDetails?.text ?? "no result"}`);
    }
    return getTextResult(tabId, result.value, limit);
  }

  private async assertNotSensitive(tabId: number, ref: string, target: RefTarget): Promise<void> {
    let node: { nodeName: string; attributes?: string[] };
    try {
      ({ node } = await this.sessions.send<{ node: { nodeName: string; attributes?: string[] } }>(
        tabId,
        "DOM.describeNode",
        { backendNodeId: target.backendNodeId },
      ));
    } catch (err) {
      this.staleNode(err, ref, target);
    }
    const attrs = node.attributes ?? [];
    const attr = (name: string) => {
      for (let i = 0; i + 1 < attrs.length; i += 2) if (attrs[i]!.toLowerCase() === name) return attrs[i + 1]!;
      return null;
    };
    const reason = sensitiveFieldReason({ tag: node.nodeName, type: attr("type"), autocomplete: attr("autocomplete") });
    if (reason) throw sensitiveFieldError(reason);
  }

  async formInput(params: unknown): Promise<FormInputResult> {
    const p = (params ?? {}) as FormInputParams;
    const value = p.value as unknown;
    const okValue =
      typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (Array.isArray(value) && value.every((v) => typeof v === "string"));
    if (!okValue) throw invalid("value must be a string, number, boolean or array of strings");
    const tabId = await this.tabId(p);
    const target = await this.target(tabId, p.ref);
    await this.assertNotSensitive(tabId, p.ref, target);
    let objectId: string | undefined;
    try {
      ({
        object: { objectId },
      } = await this.sessions.send<{ object: { objectId?: string } }>(tabId, "DOM.resolveNode", {
        backendNodeId: target.backendNodeId,
      }));
    } catch (err) {
      this.staleNode(err, p.ref, target);
    }
    if (!objectId) throw stale(`element ${p.ref} is no longer in the page; call read_page again`);
    try {
      const { result, exceptionDetails } = await this.sessions.send<{
        result: { value?: { value?: string | string[]; checked?: boolean } };
        exceptionDetails?: { text?: string; exception?: { description?: string } };
      }>(tabId, "Runtime.callFunctionOn", {
        functionDeclaration: FORM_INPUT_FUNCTION,
        objectId,
        arguments: [{ value }],
        returnByValue: true,
      });
      if (exceptionDetails) {
        const description = exceptionDetails.exception?.description ?? exceptionDetails.text ?? "failed";
        throw invalid(`form_input on ${p.ref}: ${description.split("\n")[0]!.replace(/^Error: /, "")}`);
      }
      return { tabId, ref: p.ref, ...(result.value ?? {}) };
    } finally {
      this.sessions.send(tabId, "Runtime.releaseObject", { objectId }).catch(() => {});
    }
  }
}
