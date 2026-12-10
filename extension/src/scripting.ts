// The js tool (Runtime.evaluate in the page) and the dialog tool
// (Page.handleJavaScriptDialog).
import {
  DEFAULT_JS_TIMEOUT_MS,
  DEFAULT_READ_MAX_CHARS,
  ErrorCodes,
  MAX_JS_TIMEOUT_MS,
  MAX_READ_MAX_CHARS,
  MethodError,
  type DialogParams,
  type DialogResult,
  type EvaluateParams,
  type EvaluateResult,
} from "@hermes-chrome-control/shared";
import { HANDLE_DIALOG_METHOD, type DebuggerSessions } from "./debugger.js";
import type { TabResolver } from "./input.js";

const MAX_CODE_LENGTH = 100_000;
const OBJECT_GROUP = "hermes-js";

interface RemoteObject {
  type: string;
  subtype?: string;
  value?: unknown;
  objectId?: string;
  unserializableValue?: string;
  description?: string;
}

interface EvaluateResponse {
  result: RemoteObject;
  exceptionDetails?: { text?: string; exception?: RemoteObject };
}

function invalid(message: string): MethodError {
  return new MethodError(ErrorCodes.InvalidParams, message);
}

/** The value as text: JSON when it has a JSON form, else Chrome's description. */
function render(result: RemoteObject): string {
  if (result.type === "undefined") return "undefined";
  if (result.unserializableValue !== undefined) return result.unserializableValue;
  if (result.type === "function" || result.subtype === "node" || result.subtype === "error") {
    return result.description ?? result.type;
  }
  if ("value" in result) {
    try {
      const json = JSON.stringify(result.value);
      if (json !== undefined) return json;
    } catch {
      // Fall through to the description.
    }
  }
  return result.description ?? String(result.value);
}

export interface EvaluateOptions {
  code: string;
  timeoutMs: number;
  maxChars: number;
  awaitPromise: boolean;
}

/** Validate js tool params (shared by Chrome and Firefox). */
export function parseEvaluateParams(p: EvaluateParams): EvaluateOptions {
  if (typeof p.code !== "string" || p.code.trim() === "") throw invalid("code must be a non-empty string");
  if (p.code.length > MAX_CODE_LENGTH) throw invalid(`code is longer than ${MAX_CODE_LENGTH} characters`);
  const timeoutMs = p.timeoutMs ?? DEFAULT_JS_TIMEOUT_MS;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_JS_TIMEOUT_MS) {
    throw invalid(`timeoutMs must be an integer from 1 to ${MAX_JS_TIMEOUT_MS}`);
  }
  const maxChars = p.maxChars ?? DEFAULT_READ_MAX_CHARS;
  if (!Number.isInteger(maxChars) || maxChars < 100 || maxChars > MAX_READ_MAX_CHARS) {
    throw invalid(`maxChars must be an integer from 100 to ${MAX_READ_MAX_CHARS}`);
  }
  return { code: p.code, timeoutMs, maxChars, awaitPromise: p.awaitPromise ?? true };
}

/** The js tool result for a rendered value. */
export function evaluateResult(tabId: number, type: string, output: string, maxChars: number): EvaluateResult {
  const truncated = output.length > maxChars;
  return {
    tabId,
    type,
    output: truncated ? `${output.slice(0, maxChars)}… (truncated at ${maxChars} of ${output.length} chars)` : output,
    truncated,
  };
}

/** A script_error for an exception's description. */
export function scriptThrew(description: string): MethodError {
  return new MethodError(ErrorCodes.ScriptError, `the script threw: ${description.slice(0, 2_000)}`);
}

export class PageScripts {
  constructor(
    private readonly tabs: TabResolver,
    private readonly sessions: DebuggerSessions,
  ) {}

  private async tabId(params: unknown): Promise<number> {
    const tab = await this.tabs.resolveTab((params as { tabId?: unknown } | undefined)?.tabId);
    return tab.id!;
  }

  async evaluate(params: unknown): Promise<EvaluateResult> {
    const p = (params ?? {}) as EvaluateParams;
    const { timeoutMs, maxChars, awaitPromise } = parseEvaluateParams(p);
    const tabId = await this.tabId(p);

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new MethodError(ErrorCodes.ScriptError, `the script did not finish within ${timeoutMs} ms`)),
        timeoutMs,
      );
    });
    let response: EvaluateResponse;
    try {
      response = await Promise.race([this.run(tabId, p.code!, awaitPromise, timeoutMs), timedOut]);
    } finally {
      clearTimeout(timer);
      void this.sessions.send(tabId, "Runtime.releaseObjectGroup", { objectGroup: OBJECT_GROUP }).catch(() => {});
    }
    if (response.exceptionDetails) {
      const ex = response.exceptionDetails;
      const description = ex.exception?.description ?? ex.exception?.value ?? ex.text ?? "the script threw";
      throw scriptThrew(String(description));
    }
    return evaluateResult(tabId, response.result.type, render(response.result), maxChars);
  }

  /**
   * Evaluate in REPL mode (top-level await, let/const redeclaration), which
   * hands back a returned promise unawaited; await it here, then fetch the
   * value as JSON.
   */
  private async run(tabId: number, code: string, awaitPromise: boolean, timeoutMs: number): Promise<EvaluateResponse> {
    let response = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.evaluate", {
      expression: code,
      objectGroup: OBJECT_GROUP,
      replMode: true,
      awaitPromise: true,
      // Ends synchronous runaway code (loops); the caller's race covers promises.
      timeout: timeoutMs,
      userGesture: true,
    });
    if (response.exceptionDetails) return response;
    let result = response.result;
    if (awaitPromise && result.subtype === "promise" && result.objectId) {
      response = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.awaitPromise", {
        promiseObjectId: result.objectId,
      });
      if (response.exceptionDetails) return response;
      result = response.result;
    }
    if (!result.objectId || result.type === "function" || result.subtype === "node" || result.subtype === "error") {
      return { result };
    }
    try {
      const byValue = await this.sessions.send<EvaluateResponse>(tabId, "Runtime.callFunctionOn", {
        objectId: result.objectId,
        functionDeclaration: "function () { return this; }",
        returnByValue: true,
      });
      if (!byValue.exceptionDetails) return { result: { ...byValue.result, type: result.type } };
    } catch (err) {
      // Not serialisable (cycles, too deep): fall back to the description.
      if (!(err instanceof MethodError) || err.code !== ErrorCodes.Internal) throw err;
    }
    return { result: { type: result.type, subtype: result.subtype, description: result.description } };
  }

  async dialog(params: unknown): Promise<DialogResult> {
    const p = (params ?? {}) as DialogParams;
    if (p.action !== "accept" && p.action !== "dismiss") throw invalid('action must be "accept" or "dismiss"');
    if (p.text !== undefined && typeof p.text !== "string") throw invalid("text must be a string");
    const tabId = await this.tabId(p);
    const open = this.sessions.dialog(tabId);
    if (!open) throw invalid(`no JavaScript dialog is open in tab ${tabId}`);
    if (p.text !== undefined && open.type !== "prompt") throw invalid(`text only applies to a prompt(), not an ${open.type}`);
    const command: Record<string, unknown> = { accept: p.action === "accept" };
    if (p.text !== undefined && p.action === "accept") command.promptText = p.text;
    await this.sessions.send(tabId, HANDLE_DIALOG_METHOD, command);
    this.sessions.dialogHandled(tabId);
    return { tabId, action: p.action, handled: open };
  }
}
