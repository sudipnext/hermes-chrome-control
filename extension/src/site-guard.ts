// Site approval and the blocklist, applied to every request before its handler
// runs (see gateHandlers):
//
//   - The blocklist (chrome.storage.local, edited only in the popup) refuses
//     navigating to, opening, reading or acting on matching pages.
//   - Acting on a page (input, form_input, js) needs the user's approval for
//     the page's origin. The first action on a new origin shows a prompt in
//     the tab's control bar (and in the toolbar popup) and waits: "Allow once"
//     lasts until Stop or the browser closes (chrome.storage.session), "Always
//     allow" is stored in chrome.storage.local, "Deny" refuses this origin
//     until Stop or the browser closes. Reading (screenshot, read_page, find,
//     get_text) needs no approval.
//   - "Allow all sites" (chrome.storage.local, switched only in the popup)
//     skips the approval step for every origin: no prompt, no wait, and a
//     session "Deny" doesn't apply while it is on. The blocklist still does,
//     and so does the sensitive-field guard (in the input and form handlers).
//
// The agent has no method that writes any of these stores.
import {
  APPROVAL_TIMEOUT_MS,
  DEFAULT_BLOCKLIST,
  ErrorCodes,
  MethodError,
  Methods,
  StorageKeys,
  findBlockingRule,
  originKey,
  parseBlockList,
  type ApprovalDecision,
  type ApprovalRequest,
  type BlockRule,
  type InterruptedByDialogResult,
} from "@hermes-chrome-control/shared";
import { DialogInterrupt } from "./debugger.js";
import type { Handler } from "./handlers.js";

/** The slice of chrome.storage.StorageArea used here. */
export interface StorageArea {
  get(key: string): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(key: string): Promise<void>;
}

export interface SiteGuardOptions {
  local: StorageArea;
  session: StorageArea;
  /** The pending prompts changed (overlays and the badge redraw). */
  onChange?: () => void;
  /** Make sure the tab can show the prompt (injects the overlay). */
  showPrompt?: (tabId: number) => void;
  /**
   * A prompt in this tab went away: approved, or refused (Deny, timeout,
   * Stop, the tab closed). Called after it left pending(), before onChange.
   */
  onSettled?: (tabId: number, approved: boolean) => void;
  timeoutMs?: number;
}

type Stored = Record<string, string>;

interface Waiter {
  resolve: () => void;
  reject: (err: Error) => void;
}

interface PendingApproval {
  request: ApprovalRequest;
  waiters: Waiter[];
  timer: ReturnType<typeof setTimeout>;
}

function siteBlocked(url: string, rule: BlockRule, what: string): MethodError {
  return new MethodError(
    ErrorCodes.SiteBlocked,
    `${what} ${url} is refused: it matches "${rule.source}" on the user's Hermes blocklist` +
      `${rule.label ? ` (${rule.label})` : ""}. Hermes can't use this site; ask the user to do this part themselves.`,
  );
}

function siteDenied(origin: string): MethodError {
  return new MethodError(
    ErrorCodes.SiteDenied,
    `the user denied Hermes access to ${origin}. Don't retry; ask the user (they can change this in the Hermes ` +
      "toolbar popup).",
  );
}

export class SiteGuard {
  private readonly pendingByKey = new Map<string, PendingApproval>();
  private nextId = 1;
  private readonly timeoutMs: number;

  constructor(private readonly options: SiteGuardOptions) {
    this.timeoutMs = options.timeoutMs ?? APPROVAL_TIMEOUT_MS;
  }

  async blocklist(): Promise<BlockRule[]> {
    const stored = (await this.options.local.get(StorageKeys.Blocklist))[StorageKeys.Blocklist];
    const lines = Array.isArray(stored) ? stored.filter((l): l is string => typeof l === "string") : DEFAULT_BLOCKLIST;
    return parseBlockList(lines).rules;
  }

  /** Throws site_blocked if the URL is on the blocklist. `what` starts the message, e.g. "opening". */
  async assertAllowed(url: string, what = "the page"): Promise<void> {
    const rule = findBlockingRule(await this.blocklist(), url);
    if (rule) throw siteBlocked(url, rule, what);
  }

  private async stored(area: StorageArea, key: string): Promise<Stored> {
    const value = (await area.get(key))[key];
    return value && typeof value === "object" ? { ...(value as Stored) } : {};
  }

  /** The user's standing decision for an origin, if any. */
  async decision(origin: string): Promise<ApprovalDecision | undefined> {
    const always = await this.stored(this.options.local, StorageKeys.ApprovedSites);
    if (always[origin] === "always") return "always";
    const session = await this.stored(this.options.session, StorageKeys.SessionDecisions);
    const d = session[origin];
    return d === "once" || d === "deny" ? d : undefined;
  }

  /** The user's "Allow all sites" setting. */
  async allowAllSites(): Promise<boolean> {
    return (await this.options.local.get(StorageKeys.AllowAllSites))[StorageKeys.AllowAllSites] === true;
  }

  async isApproved(url: string): Promise<boolean> {
    const origin = originKey(url);
    if (origin === null) return true;
    if (await this.allowAllSites()) return true;
    const d = await this.decision(origin);
    return d === "always" || d === "once";
  }

  /**
   * Resolve once the user has approved the page's origin; prompt if they
   * haven't decided yet. Throws site_denied or approval_timeout.
   */
  async requireApproval(tabId: number, url: string, action: string): Promise<void> {
    const origin = originKey(url);
    if (origin === null) return;
    if (await this.allowAllSites()) return;
    const d = await this.decision(origin);
    if (d === "always" || d === "once") return;
    if (d === "deny") throw siteDenied(origin);
    await this.ask(tabId, origin, action);
  }

  private ask(tabId: number, origin: string, action: string): Promise<void> {
    const key = `${tabId} ${origin}`;
    return new Promise<void>((resolve, reject) => {
      const known = this.pendingByKey.get(key);
      if (known) {
        known.waiters.push({ resolve, reject });
        return;
      }
      const request: ApprovalRequest = { id: `a${this.nextId++}`, tabId, origin, action };
      const timer = setTimeout(() => {
        this.settle(
          (p) => p.request.id === request.id,
          new MethodError(
            ErrorCodes.ApprovalTimeout,
            `timed out after ${Math.round(this.timeoutMs / 1000)} s waiting for user approval to act on ${origin} ` +
              `(the prompt is in the Hermes control bar of tab ${tabId} and in the toolbar popup). ` +
              "Ask the user to allow the site, then retry.",
          ),
        );
      }, this.timeoutMs);
      this.pendingByKey.set(key, { request, waiters: [{ resolve, reject }], timer });
      this.options.showPrompt?.(tabId);
      this.changed();
    });
  }

  /** Prompts waiting for the user. */
  pending(): ApprovalRequest[] {
    return [...this.pendingByKey.values()].map((p) => p.request);
  }

  /** The prompt to show in this tab, if any. */
  pendingFor(tabId: number): ApprovalRequest | null {
    for (const p of this.pendingByKey.values()) if (p.request.tabId === tabId) return p.request;
    return null;
  }

  /** The user answered a prompt. Returns false for an unknown (expired) one. */
  async decide(id: string, decision: ApprovalDecision): Promise<boolean> {
    const entry = [...this.pendingByKey.values()].find((p) => p.request.id === id);
    if (!entry) return false;
    const origin = entry.request.origin;
    await this.record(origin, decision);
    // The answer covers the origin, so it settles every prompt for it.
    this.settle((p) => p.request.origin === origin, decision === "deny" ? siteDenied(origin) : null);
    return true;
  }

  private async record(origin: string, decision: ApprovalDecision): Promise<void> {
    const session = await this.stored(this.options.session, StorageKeys.SessionDecisions);
    if (decision === "always") {
      const always = await this.stored(this.options.local, StorageKeys.ApprovedSites);
      always[origin] = "always";
      await this.options.local.set({ [StorageKeys.ApprovedSites]: always });
      delete session[origin];
    } else {
      session[origin] = decision;
    }
    await this.options.session.set({ [StorageKeys.SessionDecisions]: session });
  }

  /** Settle matching prompts: approve (error null) or fail them. */
  private settle(match: (p: PendingApproval) => boolean, error: Error | null): void {
    let any = false;
    for (const [key, p] of this.pendingByKey) {
      if (!match(p)) continue;
      any = true;
      clearTimeout(p.timer);
      this.pendingByKey.delete(key);
      for (const w of p.waiters) (error ? w.reject(error) : w.resolve());
      this.options.onSettled?.(p.request.tabId, error === null);
    }
    if (any) this.changed();
  }

  /**
   * The user turned "Allow all sites" on: the waiting actions go ahead.
   * Nothing is recorded per origin, so turning it off asks again.
   */
  approvePending(): void {
    this.settle(() => true, null);
  }

  /** Stop: fail every prompt and forget the session's "once" and "deny" answers. */
  async reset(error: Error): Promise<void> {
    this.settle(() => true, error);
    await this.options.session.remove(StorageKeys.SessionDecisions);
  }

  /** The tab closed: its prompts go away. */
  forgetTab(tabId: number, error: Error): void {
    this.settle((p) => p.request.tabId === tabId, error);
  }

  private changed(): void {
    this.options.onChange?.();
  }
}

/** What the gate checks before a method runs. */
type Gate = "none" | "open" | "read" | "act" | "dialog";

const GATES: Record<string, Gate> = {
  [Methods.TabCreate]: "open",
  [Methods.Navigate]: "open",
  [Methods.Screenshot]: "read",
  [Methods.ReadPage]: "read",
  [Methods.Find]: "read",
  [Methods.GetText]: "read",
  [Methods.Click]: "act",
  [Methods.MouseMove]: "act",
  [Methods.Drag]: "act",
  [Methods.Scroll]: "act",
  [Methods.Type]: "act",
  [Methods.Key]: "act",
  [Methods.FormInput]: "act",
  [Methods.Evaluate]: "act",
  [Methods.Dialog]: "dialog",
};

/** The tool name the user sees in the prompt. */
const ACTION_NAMES: Record<string, string> = {
  [Methods.Click]: "click",
  [Methods.MouseMove]: "move the mouse",
  [Methods.Drag]: "drag",
  [Methods.Scroll]: "scroll",
  [Methods.Type]: "type",
  [Methods.Key]: "press keys",
  [Methods.FormInput]: "fill in a form",
  [Methods.Evaluate]: "run JavaScript",
};

export interface GateTabs {
  resolveTab(tabId: unknown): Promise<{ id?: number; url?: string; pendingUrl?: string }>;
}

export interface GateOptions {
  /**
   * Called after an action succeeds: a page round trip that throws
   * DialogInterrupt if the action opened a dialog (its handler ran alert(),
   * say), so the result can say so.
   */
  afterAction?: (tabId: number) => Promise<void>;
  /**
   * Runs before a read (except find, which only uses the stored snapshot) or
   * an approved action: makes sure the page can answer.
   */
  beforePageWork?: (tabId: number) => Promise<unknown>;
}

function interruptedResult(err: DialogInterrupt, done?: unknown): InterruptedByDialogResult {
  const base = done && typeof done === "object" ? (done as object) : {};
  return {
    ...base,
    tabId: err.dialog.tabId,
    dialog: err.dialog,
    note: `${err.message.replace(/ in tab \d+/, "")}; the page is blocked until then`,
  };
}

const tabUrl = (tab: { url?: string; pendingUrl?: string }) => tab.url || tab.pendingUrl || "";

/** Approval is for the page as it was; if it navigated meanwhile, ask again (a few times at most). */
const MAX_APPROVAL_ROUNDS = 3;

/**
 * Wrap the handler table so every method passes the blocklist and, for
 * actions, site approval first. Methods without a gate (ping, tabs.list,
 * tabs.close, tabs.select) pass through.
 */
export function gateHandlers(
  handlers: Map<string, Handler>,
  guard: SiteGuard,
  tabs: GateTabs,
  options: GateOptions = {},
): Map<string, Handler> {
  const gated = new Map<string, Handler>();
  for (const [method, handler] of handlers) {
    const gate = GATES[method] ?? "none";
    if (gate === "none") {
      gated.set(method, handler);
      continue;
    }
    gated.set(method, async (params) => {
      const p = (params ?? {}) as { tabId?: unknown; url?: unknown; action?: unknown };
      if (gate === "open") {
        if (typeof p.url === "string") await guard.assertAllowed(p.url, "opening");
        const result = (await handler(params)) as { tab?: { url?: string } };
        // A redirect, or back/forward, can still land on a blocked page.
        if (result?.tab?.url) await guard.assertAllowed(result.tab.url, "the tab went to");
        return result;
      }
      const tab = await tabs.resolveTab(p.tabId);
      await guard.assertAllowed(tabUrl(tab));
      if (gate === "dialog") {
        if (p.action === "accept" && !(await guard.isApproved(tabUrl(tab)))) {
          throw new MethodError(
            ErrorCodes.SiteDenied,
            `accepting a dialog on ${originKey(tabUrl(tab))} needs the user's approval of that site, which it ` +
              "doesn't have; dismiss it, or ask the user to accept it themselves",
          );
        }
        return handler(params);
      }
      if (gate === "act") {
        let url = tabUrl(tab);
        for (let round = 1; ; round++) {
          await guard.requireApproval(tab.id!, url, ACTION_NAMES[method] ?? method);
          const now = tabUrl(await tabs.resolveTab(tab.id));
          if (originKey(now) === originKey(url) || round >= MAX_APPROVAL_ROUNDS) break;
          await guard.assertAllowed(now);
          url = now;
        }
        let result: unknown;
        await options.beforePageWork?.(tab.id!);
        try {
          result = await handler(params);
        } catch (err) {
          // The action opened a dialog: it happened, and the page now waits on the dialog.
          if (err instanceof DialogInterrupt) return interruptedResult(err);
          throw err;
        }
        try {
          await options.afterAction?.(tab.id!);
        } catch (err) {
          if (err instanceof DialogInterrupt) return interruptedResult(err, result);
          // The action itself succeeded; a failed probe doesn't change that.
        }
        return result;
      }
      if (method !== Methods.Find) await options.beforePageWork?.(tab.id!);
      return handler(params);
    });
  }
  return gated;
}
