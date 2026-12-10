import {
  ErrorCodes,
  MethodError,
  Methods,
  errorResponse,
  isRequest,
  type PingResult,
  type Request,
  type Response,
} from "@hermes-chrome-control/shared";
import type { TabController } from "./tabs.js";

export type Handler = (params: unknown) => unknown | Promise<unknown>;

export interface HandlerContext {
  version: string;
  /** Omitted in tests that only exercise ping and dispatch. */
  tabs?: TabController;
}

export function createHandlers(context: HandlerContext): Map<string, Handler> {
  const handlers = new Map<string, Handler>([
    [Methods.Ping, (): PingResult => ({ pong: true, version: context.version })],
  ]);
  const tabs = context.tabs;
  if (tabs) {
    handlers.set(Methods.TabsList, () => tabs.list());
    handlers.set(Methods.TabCreate, (p) => tabs.create(p));
    handlers.set(Methods.TabClose, (p) => tabs.close(p));
    handlers.set(Methods.TabSelect, (p) => tabs.select(p));
    handlers.set(Methods.Navigate, (p) => tabs.navigate(p));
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
