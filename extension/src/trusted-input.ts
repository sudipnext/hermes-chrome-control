// Firefox trusted input, extension side. The native host holds a WebDriver
// BiDi session (when Firefox runs with --remote-debugging-port) and sends
// input.performActions; pages see isTrusted events. This class finds the
// tab's BiDi browsing context (a marker attribute the host looks for) and
// tells the driver whether an action ran trusted, or whether nothing was sent
// and it should run synthetic instead. An action that may have run is never
// repeated: that's an error.
import {
  ErrorCodes,
  HostMethods,
  MethodError,
  type BidiConnectResult,
  type BidiLocateResult,
  type BidiSourceActions,
  type InputMode,
} from "@hermes-chrome-control/shared";

/** Ask the native host something; rejects with a MethodError. */
export type HostRequest = (method: string, params?: unknown, timeoutMs?: number) => Promise<unknown>;

export interface TrustedInputDeps {
  hostRequest: HostRequest;
  /** Set the marker attribute on the tab's <html> (or remove it, with null). */
  mark(tabId: number, marker: string | null): Promise<void>;
  log?: (...args: unknown[]) => void;
  randomId?: () => string;
}

/** Long enough for Firefox to dispatch a long drag or a few thousand key presses. */
const PERFORM_TIMEOUT_MS = 25_000;
const LOCATE_TIMEOUT_MS = 8_000;
const CONNECT_TIMEOUT_MS = 10_000;
/** What ping says while a check for trusted input is still running. */
export const CHECKING_NOTE = "checking for trusted input";

const codeOf = (err: unknown) => (err instanceof MethodError ? err.code : undefined);

export class TrustedInput {
  private readonly contexts = new Map<number, string>();
  private mode: InputMode = "synthetic";
  private note = "trusted input not checked yet";
  private probing: Promise<{ inputMode: InputMode; inputNote: string }> | null = null;

  constructor(private readonly deps: TrustedInputDeps) {}

  get inputMode(): InputMode {
    return this.mode;
  }

  get inputNote(): string {
    return this.note;
  }

  private set(mode: InputMode, note: string): void {
    if (mode !== this.mode) this.deps.log?.(`input mode: ${mode} (${note})`);
    this.mode = mode;
    this.note = note;
  }

  /** Ask the host whether a BiDi session is available (status, popup). One check at a time. */
  probe(): Promise<{ inputMode: InputMode; inputNote: string }> {
    this.probing ??= this.check().finally(() => (this.probing = null));
    return this.probing;
  }

  /**
   * The input mode for ping and the popup, never waiting on BiDi for longer
   * than `waitMs`: starts a check, and if that takes longer, answers with
   * what's known now (the check carries on, later calls see its result).
   */
  async status(waitMs: number): Promise<{ inputMode: InputMode; inputNote: string }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), waitMs)));
    const done = await Promise.race([this.probe(), late]).finally(() => clearTimeout(timer));
    if (done) return done;
    return { inputMode: this.mode, inputNote: this.mode === "trusted" ? this.note : CHECKING_NOTE };
  }

  private async check(): Promise<{ inputMode: InputMode; inputNote: string }> {
    try {
      const r = (await this.deps.hostRequest(HostMethods.BidiConnect, {}, CONNECT_TIMEOUT_MS)) as BidiConnectResult;
      if (r?.available) this.set("trusted", `WebDriver BiDi at ${r.endpoint}${r.browserVersion ? ` (Firefox ${r.browserVersion})` : ""}`);
      else this.set("synthetic", r?.reason ?? "WebDriver BiDi is not available");
    } catch (err) {
      this.set("synthetic", this.reasonFrom(err));
    }
    return { inputMode: this.mode, inputNote: this.note };
  }

  private reasonFrom(err: unknown): string {
    if (codeOf(err) === ErrorCodes.MethodNotFound) return "the native host is older than this extension: re-run the installer";
    return err instanceof Error ? err.message : String(err);
  }

  forget(tabId: number): void {
    this.contexts.delete(tabId);
  }

  private async locate(tabId: number): Promise<string> {
    const marker = this.deps.randomId?.() ?? crypto.randomUUID();
    await this.deps.mark(tabId, marker);
    try {
      const { context } = (await this.deps.hostRequest(HostMethods.BidiLocate, { marker }, LOCATE_TIMEOUT_MS)) as BidiLocateResult;
      this.contexts.set(tabId, context);
      return context;
    } finally {
      await this.deps.mark(tabId, null).catch(() => {});
    }
  }

  /**
   * Run the actions trusted. Resolves true if they ran, false if nothing was
   * sent (no BiDi, tab not found) so the caller should run them synthetic.
   * Throws if they may have run partway. `around` wraps the dispatch itself
   * (the control bar lets the pointer through meanwhile).
   */
  async perform(
    tabId: number,
    actions: BidiSourceActions[],
    around: <T>(run: () => Promise<T>) => Promise<T> = (run) => run(),
  ): Promise<boolean> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let context = this.contexts.get(tabId);
      const cached = context !== undefined;
      try {
        if (context === undefined) {
          // Cheap on the host (it remembers a failure for a few seconds):
          // don't mark the page when there's no session to look with.
          const r = (await this.deps.hostRequest(HostMethods.BidiConnect, {}, CONNECT_TIMEOUT_MS)) as BidiConnectResult;
          if (!r?.available) {
            this.set("synthetic", r?.reason ?? "WebDriver BiDi is not available");
            return false;
          }
          context = await this.locate(tabId);
        }
      } catch (err) {
        this.set("synthetic", this.reasonFrom(err));
        return false;
      }
      try {
        await around(() => this.deps.hostRequest(HostMethods.BidiPerform, { context, actions }, PERFORM_TIMEOUT_MS));
        this.set("trusted", this.mode === "trusted" ? this.note : "WebDriver BiDi");
        return true;
      } catch (err) {
        const code = codeOf(err);
        if (code === ErrorCodes.BidiUnavailable || code === ErrorCodes.ExtensionDisconnected || code === ErrorCodes.MethodNotFound) {
          // Nothing was dispatched. A cached context may be gone (tab
          // discarded, session restarted): look it up again, once.
          this.contexts.delete(tabId);
          if (cached && code === ErrorCodes.BidiUnavailable) continue;
          this.set("synthetic", this.reasonFrom(err));
          return false;
        }
        throw new MethodError(
          ErrorCodes.Internal,
          `trusted input (WebDriver BiDi) failed and may have run partway, so it wasn't repeated: ${
            err instanceof Error ? err.message : String(err)
          }. Check the page (screenshot) before retrying.`,
        );
      }
    }
    return false;
  }
}
