import { describe, expect, it } from "vitest";
import {
  KeyParseError,
  Modifier,
  comboToKeyEvents,
  parseKeyCombo,
  parseKeySequence,
  parseModifiers,
} from "../src/keys.js";

describe("parseKeyCombo", () => {
  it("parses named keys case-insensitively", () => {
    expect(parseKeyCombo("Enter").key).toEqual({ key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    expect(parseKeyCombo("enter").key?.key).toBe("Enter");
    expect(parseKeyCombo("Return").key?.key).toBe("Enter");
    expect(parseKeyCombo("esc").key).toMatchObject({ key: "Escape", windowsVirtualKeyCode: 27 });
    expect(parseKeyCombo("ArrowDown").key).toMatchObject({ code: "ArrowDown", windowsVirtualKeyCode: 40 });
    expect(parseKeyCombo("F5").key).toMatchObject({ key: "F5", code: "F5", windowsVirtualKeyCode: 116 });
    expect(parseKeyCombo("Space").key).toMatchObject({ key: " ", code: "Space", text: " " });
  });

  it("parses letters, digits and punctuation", () => {
    expect(parseKeyCombo("a")).toEqual({
      modifiers: [],
      modifierMask: 0,
      key: { key: "a", code: "KeyA", windowsVirtualKeyCode: 65, text: "a" },
    });
    expect(parseKeyCombo("7").key).toMatchObject({ key: "7", code: "Digit7", windowsVirtualKeyCode: 55 });
    expect(parseKeyCombo("/").key).toMatchObject({ key: "/", code: "Slash", windowsVirtualKeyCode: 191 });
  });

  it("parses ctrl+a", () => {
    const combo = parseKeyCombo("ctrl+a");
    expect(combo.modifierMask).toBe(Modifier.Ctrl);
    expect(combo.modifiers.map((m) => m.key)).toEqual(["Control"]);
    expect(combo.key).toMatchObject({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 });
  });

  it("parses shift+Tab", () => {
    const combo = parseKeyCombo("shift+Tab");
    expect(combo.modifierMask).toBe(Modifier.Shift);
    expect(combo.key).toMatchObject({ key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
  });

  it("accepts modifier aliases in any case and order", () => {
    expect(parseKeyCombo("Control+Shift+T").modifierMask).toBe(Modifier.Ctrl | Modifier.Shift);
    expect(parseKeyCombo("cmd+c").modifierMask).toBe(Modifier.Meta);
    expect(parseKeyCombo("option+x").modifierMask).toBe(Modifier.Alt);
    expect(parseKeyCombo("shift+ctrl+alt+meta+k").modifierMask).toBe(15);
  });

  it("applies shift to printable keys", () => {
    expect(parseKeyCombo("shift+a").key).toMatchObject({ key: "A", code: "KeyA", text: "A" });
    expect(parseKeyCombo("shift+1").key).toMatchObject({ key: "!", code: "Digit1", text: "!" });
    expect(parseKeyCombo("shift+/").key).toMatchObject({ key: "?", code: "Slash" });
  });

  it("implies shift for uppercase letters and shifted symbols", () => {
    const upper = parseKeyCombo("A");
    expect(upper.modifierMask).toBe(Modifier.Shift);
    expect(upper.key).toMatchObject({ key: "A", code: "KeyA", windowsVirtualKeyCode: 65 });
    expect(parseKeyCombo("ctrl+T").modifierMask).toBe(Modifier.Ctrl | Modifier.Shift);
    expect(parseKeyCombo("?")).toMatchObject({ modifierMask: Modifier.Shift, key: { key: "?", code: "Slash" } });
  });

  it("treats a trailing + as the plus key (shift+= on a US layout)", () => {
    expect(parseKeyCombo("ctrl++")).toMatchObject({
      modifierMask: Modifier.Ctrl | Modifier.Shift,
      key: { key: "+", code: "Equal" },
    });
    expect(parseKeyCombo("+")).toMatchObject({ key: { key: "+", code: "Equal" } });
    expect(parseKeyCombo("ctrl+plus").key?.key).toBe("+");
  });

  it("allows a modifier alone", () => {
    expect(parseKeyCombo("shift")).toMatchObject({ modifierMask: Modifier.Shift, key: undefined });
  });

  it("rejects unknown keys and modifiers", () => {
    expect(() => parseKeyCombo("ctrl+nope")).toThrow(KeyParseError);
    expect(() => parseKeyCombo("hyper+a")).toThrow(/unknown modifier "hyper"/);
    expect(() => parseKeyCombo("")).toThrow(KeyParseError);
    expect(() => parseKeyCombo("é")).toThrow(/unknown key/);
  });
});

describe("parseKeySequence", () => {
  it("splits combos on whitespace", () => {
    const combos = parseKeySequence(" ctrl+a  Delete ");
    expect(combos.map((c) => c.key?.key)).toEqual(["a", "Delete"]);
  });

  it("rejects an empty sequence", () => {
    expect(() => parseKeySequence("   ")).toThrow(KeyParseError);
  });
});

describe("comboToKeyEvents", () => {
  it("sends keyDown with text for a printable key", () => {
    expect(comboToKeyEvents(parseKeyCombo("Enter"))).toEqual([
      {
        type: "keyDown",
        modifiers: 0,
        key: "Enter",
        code: "Enter",
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        text: "\r",
        unmodifiedText: "\r",
      },
      { type: "keyUp", modifiers: 0, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 },
    ]);
  });

  it("wraps the key in modifier presses for ctrl+a, without text", () => {
    const events = comboToKeyEvents(parseKeyCombo("ctrl+a"));
    expect(events.map((e) => [e.type, e.key, e.modifiers, e.text])).toEqual([
      ["rawKeyDown", "Control", Modifier.Ctrl, undefined],
      ["rawKeyDown", "a", Modifier.Ctrl, undefined],
      ["keyUp", "a", Modifier.Ctrl, undefined],
      ["keyUp", "Control", 0, undefined],
    ]);
    expect(events[0]).toMatchObject({ code: "ControlLeft", windowsVirtualKeyCode: 17, location: 1 });
  });

  it("keeps text for shift combos", () => {
    const events = comboToKeyEvents(parseKeyCombo("shift+a"));
    expect(events.map((e) => [e.type, e.key, e.modifiers, e.text])).toEqual([
      ["rawKeyDown", "Shift", Modifier.Shift, undefined],
      ["keyDown", "A", Modifier.Shift, "A"],
      ["keyUp", "A", Modifier.Shift, undefined],
      ["keyUp", "Shift", 0, undefined],
    ]);
  });

  it("sends shift+Tab as rawKeyDown (Tab inserts no text)", () => {
    const events = comboToKeyEvents(parseKeyCombo("shift+Tab"));
    expect(events.map((e) => [e.type, e.key, e.modifiers])).toEqual([
      ["rawKeyDown", "Shift", Modifier.Shift],
      ["rawKeyDown", "Tab", Modifier.Shift],
      ["keyUp", "Tab", Modifier.Shift],
      ["keyUp", "Shift", 0],
    ]);
  });

  it("releases several modifiers in reverse order", () => {
    const events = comboToKeyEvents(parseKeyCombo("ctrl+shift+t"));
    expect(events.map((e) => [e.type, e.key, e.modifiers])).toEqual([
      ["rawKeyDown", "Control", Modifier.Ctrl],
      ["rawKeyDown", "Shift", Modifier.Ctrl | Modifier.Shift],
      ["rawKeyDown", "T", Modifier.Ctrl | Modifier.Shift],
      ["keyUp", "T", Modifier.Ctrl | Modifier.Shift],
      ["keyUp", "Shift", Modifier.Ctrl],
      ["keyUp", "Control", 0],
    ]);
  });
});

describe("parseModifiers", () => {
  it("builds a bitmask", () => {
    expect(parseModifiers(undefined)).toBe(0);
    expect(parseModifiers("")).toBe(0);
    expect(parseModifiers("ctrl")).toBe(Modifier.Ctrl);
    expect(parseModifiers("shift+Ctrl")).toBe(Modifier.Shift | Modifier.Ctrl);
    expect(() => parseModifiers("ctrl+a")).toThrow(KeyParseError);
  });
});
