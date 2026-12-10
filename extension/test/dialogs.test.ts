import { describe, expect, it } from "vitest";
import { ErrorCodes, MethodError, type DialogInfo } from "@hermes-chrome-control/shared";
import {
  DebuggerSessions,
  DialogInterrupt,
  type DebuggeeLike,
  type DebuggerApi,
  type DetachListener,
  type EventListener,
} from "../src/debugger.js";

/** A debugger whose commands can be held open, with CDP events. */
class DialogDebugger implements DebuggerApi {
  readonly attached = new Set<number>();
  readonly commands: Array<[number, string, unknown]> = [];
  /** Commands that don't return until released. */
  hold = new Set<string>();
  private readonly held: Array<() => void> = [];
  private readonly detachListeners = new Set<DetachListener>();
  private readonly eventListeners = new Set<EventListener>();
  onDetach = {
    addListener: (cb: DetachListener) => void this.detachListeners.add(cb),
    removeListener: (cb: DetachListener) => void this.detachListeners.delete(cb),
  };
  onEvent = {
    addListener: (cb: EventListener) => void this.eventListeners.add(cb),
    removeListener: (cb: EventListener) => void this.eventListeners.delete(cb),
  };

  async attach(target: DebuggeeLike): Promise<void> {
    this.attached.add(target.tabId!);
  }

  async detach(target: DebuggeeLike): Promise<void> {
    this.attached.delete(target.tabId!);
    for (const l of this.detachListeners) l(target, "target_closed");
  }

  async sendCommand(target: DebuggeeLike, method: string, params?: object): Promise<unknown> {
    this.commands.push([target.tabId!, method, params]);
    if (this.hold.has(method)) await new Promise<void>((r) => this.held.push(r));
    return { ok: method };
  }

  release(): void {
    for (const r of this.held.splice(0)) r();
  }

  event(tabId: number, method: string, params?: object): void {
    for (const l of this.eventListeners) l({ tabId }, method, params);
  }
}

const alertEvent = { type: "alert", message: "hello", url: "https://example.com/" };

describe("DebuggerSessions dialogs", () => {
  it("enables Page events on attach when asked", async () => {
    const api = new DialogDebugger();
    const sessions = new DebuggerSessions(api, { pageEvents: true });
    await sessions.send(1, "Runtime.evaluate");
    expect(api.commands.map(([, m]) => m)).toEqual(["Page.enable", "Runtime.evaluate"]);
  });

  it("tracks an open dialog, reports it, and refuses other commands until it is handled", async () => {
    const api = new DialogDebugger();
    const seen: Array<[number, DialogInfo | null]> = [];
    const sessions = new DebuggerSessions(api, { pageEvents: true, onDialog: (t, d) => seen.push([t, d]) });
    await sessions.send(1, "A");
    api.event(1, "Page.javascriptDialogOpening", alertEvent);
    expect(sessions.dialog(1)).toEqual({ tabId: 1, type: "alert", message: "hello", url: "https://example.com/" });
    expect(seen).toEqual([[1, sessions.dialog(1)]]);

    const err = (await sessions.send(1, "Input.dispatchMouseEvent").catch((e: unknown) => e)) as MethodError;
    expect(err.code).toBe(ErrorCodes.DialogOpen);
    expect(err.message).toMatch(/JavaScript alert \("hello"\) is open in tab 1.*dialog tool/);
    // Other tabs are unaffected; handling the dialog is allowed.
    await expect(sessions.send(2, "B")).resolves.toEqual({ ok: "B" });
    await expect(sessions.send(1, "Page.handleJavaScriptDialog", { accept: true })).resolves.toBeTruthy();

    api.event(1, "Page.javascriptDialogClosed", { result: true });
    expect(sessions.dialog(1)).toBeUndefined();
    expect(seen.at(-1)).toEqual([1, null]);
    await expect(sessions.send(1, "C")).resolves.toEqual({ ok: "C" });
  });

  it("interrupts a command that is waiting when a dialog opens", async () => {
    const api = new DialogDebugger();
    const sessions = new DebuggerSessions(api, { pageEvents: true });
    await sessions.send(1, "A");
    api.hold.add("Input.dispatchMouseEvent");
    const pending = sessions.send(1, "Input.dispatchMouseEvent").catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 0));
    api.event(1, "Page.javascriptDialogOpening", { ...alertEvent, type: "prompt", defaultPrompt: "x" });
    const err = await pending;
    expect(err).toBeInstanceOf(DialogInterrupt);
    expect((err as DialogInterrupt).dialog).toMatchObject({ type: "prompt", defaultPrompt: "x" });
    api.release();
  });

  it("forgets dialogs when the session ends", async () => {
    const api = new DialogDebugger();
    const seen: Array<DialogInfo | null> = [];
    const sessions = new DebuggerSessions(api, { pageEvents: true, onDialog: (_, d) => seen.push(d) });
    await sessions.send(1, "A");
    api.event(1, "Page.javascriptDialogOpening", alertEvent);
    await sessions.detach(1);
    expect(sessions.dialog(1)).toBeUndefined();
    expect(seen.at(-1)).toBeNull();
  });
});
