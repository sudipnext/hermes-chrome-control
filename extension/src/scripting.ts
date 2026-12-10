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

interface RemoteObject {
  type: string;
  subtype?: string;
  value?: unknown;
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
    const awaitPromise = p.awaitPromise ?? true;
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
      response = await Promise.race([
        this.sessions.send<EvaluateResponse>(tabId, "Runtime.evaluate", {
          expression: p.code,
          returnByValue: true,
          awaitPromise,
          // Top-level await and re-declaring let/const across calls.
          replMode: true,
          // Ends synchronous runaway code (loops); the race above covers promises.
          timeout: timeoutMs,
          userGesture: true,
        }),
        timedOut,
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (response.exceptionDetails) {
      const ex = response.exceptionDetails;
      const description = ex.exception?.description ?? ex.exception?.value ?? ex.text ?? "the script threw";
      throw new MethodError(ErrorCodes.ScriptError, `the script threw: ${String(description).slice(0, 2_000)}`);
    }
    const output = render(response.result);
    const truncated = output.length > maxChars;
    return {
      tabId,
      type: response.result.type,
      output: truncated ? `${output.slice(0, maxChars)}… (truncated at ${maxChars} of ${output.length} chars)` : output,
      truncated,
    };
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
