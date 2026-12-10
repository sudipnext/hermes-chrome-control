import { describe, expect, it } from "vitest";
import { ErrorCodes, HostMethods, MethodError, parseKeySequence } from "@hermes-chrome-control/shared";
import { clickActions, dragActions, keyActions, scrollActions, typeActions } from "../src/bidi-actions.js";
import { TrustedInput } from "../src/trusted-input.js";

describe("BiDi actions", () => {
  it("clicks with modifiers held around the pointer, tick by tick", () => {
    const [keys, ptr] = clickActions(10.4, 20.6, "right", 2, [{ key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 }]);
    expect(keys!.actions).toEqual([{ type: "keyDown", value: "\uE009" }, ...Array(5).fill({ type: "pause" }), { type: "keyUp", value: "\uE009" }]);
    expect(ptr!.actions).toEqual([
      { type: "pause" },
      { type: "pointerMove", x: 10, y: 21, origin: "viewport" },
      { type: "pointerDown", button: 2 },
      { type: "pointerUp", button: 2 },
      { type: "pointerDown", button: 2 },
      { type: "pointerUp", button: 2 },
      { type: "pause" },
    ]);
    expect(clickActions(1, 2, "left", 1)).toHaveLength(1);
  });

  it("drags in steps and scrolls with a wheel source", () => {
    const moves = dragActions({ x: 0, y: 0 }, { x: 100, y: 50 }, 4)[0]!.actions.filter((a) => a.type === "pointerMove");
    expect(moves.at(-1)).toMatchObject({ x: 100, y: 50 });
    expect(moves).toHaveLength(5);
    expect(scrollActions(5, 6, 0, 300)[0]).toMatchObject({ type: "wheel", actions: [{ type: "scroll", x: 5, y: 6, deltaY: 300 }] });
  });

  it("maps key combos and text to WebDriver key values", () => {
    expect(keyActions(parseKeySequence("ctrl+a Enter"))[0]!.actions).toEqual([
      { type: "keyDown", value: "\uE009" },
      { type: "keyDown", value: "a" },
      { type: "keyUp", value: "a" },
      { type: "keyUp", value: "\uE009" },
      { type: "keyDown", value: "\uE007" },
      { type: "keyUp", value: "\uE007" },
    ]);
    expect(typeActions("é\n😀")[0]!.actions.map((a) => a.value)).toEqual(["é", "é", "\uE007", "\uE007", "😀", "😀"]);
  });
});

function fakeHost(answers: Record<string, (params: any) => unknown>) {
  const calls: string[] = [];
  return {
    calls,
    hostRequest: async (method: string, params?: unknown) => {
      calls.push(method);
      return answers[method]!(params);
    },
  };
}

describe("TrustedInput (extension)", () => {
  const marks: Array<string | null> = [];
  const mark = async (_tab: number, m: string | null) => void marks.push(m);

  it("finds the context once, then performs trusted", async () => {
    const host = fakeHost({
      [HostMethods.BidiConnect]: () => ({ available: true, endpoint: "ws://x/session" }),
      [HostMethods.BidiLocate]: () => ({ context: "ctx" }),
      [HostMethods.BidiPerform]: () => ({}),
    });
    const t = new TrustedInput({ hostRequest: host.hostRequest, mark, randomId: () => "m1" });
    expect(await t.perform(1, [])).toBe(true);
    expect(await t.perform(1, [])).toBe(true);
    expect(host.calls).toEqual([HostMethods.BidiConnect, HostMethods.BidiLocate, HostMethods.BidiPerform, HostMethods.BidiPerform]);
    expect(marks).toEqual(["m1", null]);
    expect(t.inputMode).toBe("trusted");
  });

  it("falls back (false) when BiDi is unavailable or the host is old, without marking the page", async () => {
    marks.length = 0;
    const off = fakeHost({ [HostMethods.BidiConnect]: () => ({ available: false, reason: "no port" }) });
    const t = new TrustedInput({ hostRequest: off.hostRequest, mark });
    expect(await t.perform(1, [])).toBe(false);
    expect(t.inputMode).toBe("synthetic");
    expect(t.inputNote).toBe("no port");
    expect(marks).toEqual([]);
    const old = new TrustedInput({
      hostRequest: async () => {
        throw new MethodError(ErrorCodes.MethodNotFound, "unknown host method");
      },
      mark,
    });
    expect(await old.perform(1, [])).toBe(false);
    expect(old.inputNote).toMatch(/re-run the installer/);
  });

  it("looks the context up again once when a cached one is gone", async () => {
    let performs = 0;
    let locates = 0;
    const host = fakeHost({
      [HostMethods.BidiConnect]: () => ({ available: true }),
      [HostMethods.BidiLocate]: () => ({ context: `ctx${locates++}` }),
      [HostMethods.BidiPerform]: (p) => {
        performs++;
        // ctx0 goes away after the first action (tab discarded, session restarted).
        if (p.context === "ctx0" && performs > 1) throw new MethodError(ErrorCodes.BidiUnavailable, "no such frame");
        return {};
      },
    });
    const t = new TrustedInput({ hostRequest: host.hostRequest, mark });
    expect(await t.perform(1, [])).toBe(true); // ctx0
    expect(await t.perform(1, [])).toBe(true); // ctx0 fails before dispatch, ctx1 works
    expect([performs, locates]).toEqual([3, 2]);
  });

  it("never repeats an action that may have run", async () => {
    const host = fakeHost({
      [HostMethods.BidiConnect]: () => ({ available: true }),
      [HostMethods.BidiLocate]: () => ({ context: "ctx" }),
      [HostMethods.BidiPerform]: () => {
        throw new MethodError(ErrorCodes.BidiFailed, "boom");
      },
    });
    const t = new TrustedInput({ hostRequest: host.hostRequest, mark });
    await expect(t.perform(1, [])).rejects.toThrow(/may have run partway/);
    expect(host.calls.filter((c) => c === HostMethods.BidiPerform)).toHaveLength(1);
  });
});
