import {
  ErrorCodes,
  MethodError,
  Methods,
  errorResponse,
  isRequest,
  type PingResult,
  type Request,
  type Response,
  type BrowserName,
  type InputMode,
} from "@hermes-chrome-control/shared";
import type { InputController } from "./input.js";
import type { PageReader } from "./page-reader.js";
import type { PageScripts } from "./scripting.js";
import type { TabController } from "./tabs.js";

export type Handler = (params: unknown) => unknown | Promise<unknown>;

/** What each tool group needs; CdpDriver and DomDriver each provide them. */
export type InputHandlers = Pick<InputController, "screenshot" | "click" | "mouseMove" | "drag" | "scroll" | "type" | "key">;
export type ReaderHandlers = Pick<PageReader, "read" | "find" | "getText" | "formInput">;
export type ScriptHandlers = Pick<PageScripts, "evaluate" | "dialog">;

export interface HandlerContext {
  version: string;
  /** The browser this build runs in (reported by ping). */
  browser?: BrowserName;
  /** How input reaches pages (reported by ping). */
  inputMode?: InputMode;
  /** Checks how input reaches pages now (Firefox); wins over inputMode. */
  inputStatus?: () => Promise<{ inputMode: InputMode; inputNote?: string }>;
  /** Read-only view of the user's "Allow all sites" setting, for ping (and so the status tool). */
  allowAllSites?: () => Promise<boolean>;
  /** Omitted in tests that only exercise ping and dispatch. */
  tabs?: TabController;
  input?: InputHandlers;
  reader?: ReaderHandlers;
  scripts?: ScriptHandlers;
}

export function createHandlers(context: HandlerContext): Map<string, Handler> {
  const handlers = new Map<string, Handler>([
    [
      Methods.Ping,
      async (): Promise<PingResult> => {
        const input = (await context.inputStatus?.()) ?? (context.inputMode ? { inputMode: context.inputMode } : {});
        return {
          pong: true,
          version: context.version,
          allowAllSites: (await context.allowAllSites?.()) ?? false,
          ...(context.browser ? { browser: context.browser } : {}),
          ...input,
        };
      },
    ],
  ]);
  const tabs = context.tabs;
  if (tabs) {
    handlers.set(Methods.TabsList, () => tabs.list());
    handlers.set(Methods.TabCreate, (p) => tabs.create(p));
    handlers.set(Methods.TabClose, (p) => tabs.close(p));
    handlers.set(Methods.TabSelect, (p) => tabs.select(p));
    handlers.set(Methods.Navigate, (p) => tabs.navigate(p));
  }
  const input = context.input;
  if (input) {
    handlers.set(Methods.Screenshot, (p) => input.screenshot(p));
    handlers.set(Methods.Click, (p) => input.click(p));
    handlers.set(Methods.MouseMove, (p) => input.mouseMove(p));
    handlers.set(Methods.Drag, (p) => input.drag(p));
    handlers.set(Methods.Scroll, (p) => input.scroll(p));
    handlers.set(Methods.Type, (p) => input.type(p));
    handlers.set(Methods.Key, (p) => input.key(p));
  }
  const reader = context.reader;
  if (reader) {
    handlers.set(Methods.ReadPage, (p) => reader.read(p));
    handlers.set(Methods.Find, (p) => reader.find(p));
    handlers.set(Methods.GetText, (p) => reader.getText(p));
    handlers.set(Methods.FormInput, (p) => reader.formInput(p));
  }
  const scripts = context.scripts;
  if (scripts) {
    handlers.set(Methods.Evaluate, (p) => scripts.evaluate(p));
    handlers.set(Methods.Dialog, (p) => scripts.dialog(p));
  }
  return handlers;
}

/**
 * Run one request against the handler table. Always resolves to a response;
 * handler exceptions become `internal_error` responses. Returns null for
 * messages that aren't requests (nothing to answer).
 */
export async function dispatch(
  handlers: Map<string, Handler>,
  message: unknown,
): Promise<Response | null> {
  if (!isRequest(message)) return null;
  const request: Request = message;
  const handler = handlers.get(request.method);
  if (!handler) {
    return errorResponse(request.id, ErrorCodes.MethodNotFound, `unknown method: ${request.method}`);
  }
  try {
    const result = await handler(request.params);
    return { id: request.id, result: result ?? null };
  } catch (err) {
    if (err instanceof MethodError) return errorResponse(request.id, err.code, err.message, err.data);
    const message = err instanceof Error ? err.message : String(err);
    return errorResponse(request.id, ErrorCodes.Internal, message);
  }
}
