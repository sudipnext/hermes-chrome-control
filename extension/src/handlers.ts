import {
  ErrorCodes,
  errorResponse,
  isRequest,
  type PingResult,
  type Request,
  type Response,
} from "@hermes-chrome-control/shared";

export type Handler = (params: unknown) => unknown | Promise<unknown>;

export interface HandlerContext {
  version: string;
}

export function createHandlers(context: HandlerContext): Map<string, Handler> {
  return new Map<string, Handler>([
    ["ping", (): PingResult => ({ pong: true, version: context.version })],
  ]);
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
    const message = err instanceof Error ? err.message : String(err);
    return errorResponse(request.id, ErrorCodes.Internal, message);
  }
}
