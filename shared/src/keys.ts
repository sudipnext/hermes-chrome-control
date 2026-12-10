// Key combos ("ctrl+a", "shift+Tab", "Enter") -> CDP Input.dispatchKeyEvent
// parameters, US keyboard layout. Values follow the UI Events KeyboardEvent
// key / code specs and the Windows virtual-key codes Chrome expects.

/** CDP modifier bits. */
export const Modifier = { Alt: 1, Ctrl: 2, Meta: 4, Shift: 8 } as const;

export interface KeyDefinition {
  /** KeyboardEvent.key */
  key: string;
  /** KeyboardEvent.code */
  code: string;
  windowsVirtualKeyCode: number;
  /** Text the key inserts, if any. */
  text?: string;
  /** 1 = left (modifiers), 3 = numpad. */
  location?: number;
}

export interface KeyCombo {
  /** Modifier keys to hold, in press order. */
  modifiers: KeyDefinition[];
  /** Bitmask of the held modifiers. */
  modifierMask: number;
  /** The main key; absent for a modifier pressed alone ("shift"). */
  key?: KeyDefinition;
}

const MODIFIER_KEYS: Record<string, { def: KeyDefinition; bit: number }> = {
  alt: { def: { key: "Alt", code: "AltLeft", windowsVirtualKeyCode: 18, location: 1 }, bit: Modifier.Alt },
  ctrl: { def: { key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, location: 1 }, bit: Modifier.Ctrl },
  meta: { def: { key: "Meta", code: "MetaLeft", windowsVirtualKeyCode: 91, location: 1 }, bit: Modifier.Meta },
  shift: { def: { key: "Shift", code: "ShiftLeft", windowsVirtualKeyCode: 16, location: 1 }, bit: Modifier.Shift },
};

const MODIFIER_ALIASES: Record<string, keyof typeof MODIFIER_KEYS> = {
  alt: "alt",
  option: "alt",
  opt: "alt",
  ctrl: "ctrl",
  control: "ctrl",
  meta: "meta",
  cmd: "meta",
  command: "meta",
  super: "meta",
  win: "meta",
  windows: "meta",
  shift: "shift",
};

const NAMED_KEYS: Record<string, KeyDefinition> = {};
function named(names: string[], def: KeyDefinition): void {
  for (const n of names) NAMED_KEYS[n.toLowerCase()] = def;
}

named(["Enter", "Return"], { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
named(["Tab"], { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
named(["Backspace"], { key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
named(["Escape", "Esc"], { key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
named(["Space", "Spacebar"], { key: " ", code: "Space", windowsVirtualKeyCode: 32, text: " " });
named(["Delete", "Del"], { key: "Delete", code: "Delete", windowsVirtualKeyCode: 46 });
named(["Insert", "Ins"], { key: "Insert", code: "Insert", windowsVirtualKeyCode: 45 });
named(["Home"], { key: "Home", code: "Home", windowsVirtualKeyCode: 36 });
named(["End"], { key: "End", code: "End", windowsVirtualKeyCode: 35 });
named(["PageUp", "PgUp"], { key: "PageUp", code: "PageUp", windowsVirtualKeyCode: 33 });
named(["PageDown", "PgDn"], { key: "PageDown", code: "PageDown", windowsVirtualKeyCode: 34 });
named(["ArrowLeft", "Left"], { key: "ArrowLeft", code: "ArrowLeft", windowsVirtualKeyCode: 37 });
named(["ArrowUp", "Up"], { key: "ArrowUp", code: "ArrowUp", windowsVirtualKeyCode: 38 });
named(["ArrowRight", "Right"], { key: "ArrowRight", code: "ArrowRight", windowsVirtualKeyCode: 39 });
named(["ArrowDown", "Down"], { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 });
named(["CapsLock"], { key: "CapsLock", code: "CapsLock", windowsVirtualKeyCode: 20 });
named(["ContextMenu", "Menu"], { key: "ContextMenu", code: "ContextMenu", windowsVirtualKeyCode: 93 });
for (let i = 1; i <= 12; i++) named([`F${i}`], { key: `F${i}`, code: `F${i}`, windowsVirtualKeyCode: 111 + i });

/** US layout punctuation: unshifted char, shifted char, code, virtual key. */
const PUNCTUATION: Array<[string, string, string, number]> = [
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
];
const SHIFTED_DIGITS = ")!@#$%^&*(";

/** A single printable character -> its key, and whether it needs shift. */
function charKey(ch: string): { def: KeyDefinition; shift: boolean } | undefined {
  if (/^[a-z]$/.test(ch)) {
    const upper = ch.toUpperCase();
    return { def: { key: ch, code: `Key${upper}`, windowsVirtualKeyCode: upper.charCodeAt(0), text: ch }, shift: false };
  }
  if (/^[A-Z]$/.test(ch)) {
    return { def: { key: ch, code: `Key${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), text: ch }, shift: true };
  }
  if (/^[0-9]$/.test(ch)) {
    return { def: { key: ch, code: `Digit${ch}`, windowsVirtualKeyCode: ch.charCodeAt(0), text: ch }, shift: false };
  }
  const shiftedDigit = SHIFTED_DIGITS.indexOf(ch);
  if (shiftedDigit >= 0) {
    return {
      def: { key: ch, code: `Digit${shiftedDigit}`, windowsVirtualKeyCode: 48 + shiftedDigit, text: ch },
      shift: true,
    };
  }
  for (const [plain, shifted, code, vk] of PUNCTUATION) {
    if (ch === plain) return { def: { key: ch, code, windowsVirtualKeyCode: vk, text: ch }, shift: false };
    if (ch === shifted) return { def: { key: ch, code, windowsVirtualKeyCode: vk, text: ch }, shift: true };
  }
  return undefined;
}

/** Apply shift to a letter, digit or punctuation key ("shift+a" types "A"). */
function shifted(def: KeyDefinition): KeyDefinition {
  if (def.text === undefined || def.text.length !== 1 || def.text === "\r" || def.text === " ") return def;
  const ch = def.text;
  let out = ch;
  if (/^[a-z]$/.test(ch)) out = ch.toUpperCase();
  else if (/^[0-9]$/.test(ch)) out = SHIFTED_DIGITS[Number(ch)]!;
  else {
    const row = PUNCTUATION.find(([plain]) => plain === ch);
    if (row) out = row[1];
  }
  return { ...def, key: out, text: out };
}

export class KeyParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyParseError";
  }
}

/** Parse one combo, e.g. "ctrl+shift+t", "Enter", "shift+Tab", "ctrl++". */
export function parseKeyCombo(combo: string): KeyCombo {
  const trimmed = combo.trim();
  if (trimmed === "") throw new KeyParseError("empty key combo");
  // Split on "+", but a trailing "+" (as in "ctrl++" or "+") is the key itself.
  const parts: string[] = [];
  let rest = trimmed;
  while (rest.length > 0) {
    const i = rest.indexOf("+");
    if (i === -1 || i === rest.length - 1) {
      parts.push(rest);
      break;
    }
    if (i === 0) throw new KeyParseError(`bad key combo: ${combo}`);
    parts.push(rest.slice(0, i));
    rest = rest.slice(i + 1);
  }

  const modifiers: KeyDefinition[] = [];
  let mask = 0;
  let main: KeyDefinition | undefined;
  parts.forEach((part, index) => {
    const alias = MODIFIER_ALIASES[part.toLowerCase()];
    const last = index === parts.length - 1;
    if (alias) {
      // A modifier on its own ("shift", "ctrl+alt") is pressed and released.
      const m = MODIFIER_KEYS[alias]!;
      if (!(mask & m.bit)) {
        modifiers.push(m.def);
        mask |= m.bit;
      }
      return;
    }
    if (!last) throw new KeyParseError(`unknown modifier "${part}" in ${combo}; use ctrl, shift, alt or meta`);
    const namedKey = NAMED_KEYS[part.toLowerCase()];
    if (namedKey) {
      main = namedKey;
      return;
    }
    // Single characters are case-sensitive: "A" means shift+a.
    // "+" is shift+= on a US keyboard; "plus" spells it inside a combo.
    const char = part.toLowerCase() === "plus" ? "+" : part;
    const ch = char.length === 1 ? charKey(char) : undefined;
    if (!ch) throw new KeyParseError(`unknown key "${part}" in ${combo}`);
    main = ch.def;
    if (ch.shift && !(mask & Modifier.Shift)) {
      modifiers.push(MODIFIER_KEYS.shift!.def);
      mask |= Modifier.Shift;
    }
  });
  if (main && mask & Modifier.Shift) main = shifted(main);
  return { modifiers, modifierMask: mask, key: main };
}

/** Parse "ctrl+a Delete" into combos (space-separated). */
export function parseKeySequence(keys: string): KeyCombo[] {
  const combos = keys.trim().split(/\s+/).filter(Boolean);
  if (combos.length === 0) throw new KeyParseError("keys is empty");
  return combos.map(parseKeyCombo);
}

/** Parameters for CDP Input.dispatchKeyEvent. */
export interface KeyEventParams {
  type: "keyDown" | "rawKeyDown" | "keyUp";
  modifiers: number;
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  nativeVirtualKeyCode: number;
  text?: string;
  unmodifiedText?: string;
  location?: number;
}

function keyEvent(type: KeyEventParams["type"], def: KeyDefinition, modifiers: number, text?: string): KeyEventParams {
  const event: KeyEventParams = {
    type,
    modifiers,
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
    nativeVirtualKeyCode: def.windowsVirtualKeyCode,
  };
  if (text !== undefined) {
    event.text = text;
    event.unmodifiedText = text;
  }
  if (def.location !== undefined) event.location = def.location;
  return event;
}

/**
 * The key events for one combo: modifiers down in order, the key down/up,
 * modifiers up in reverse. A key that inserts text sends keyDown with text
 * (so keypress / input fire) unless ctrl, alt or meta is held, in which case
 * it is a shortcut and sends rawKeyDown without text.
 */
export function comboToKeyEvents(combo: KeyCombo): KeyEventParams[] {
  const events: KeyEventParams[] = [];
  let held = 0;
  const bitOf = (def: KeyDefinition) => Object.values(MODIFIER_KEYS).find((m) => m.def === def)!.bit;
  for (const m of combo.modifiers) {
    held |= bitOf(m);
    events.push(keyEvent("rawKeyDown", m, held));
  }
  if (combo.key) {
    const shortcut = (held & (Modifier.Ctrl | Modifier.Alt | Modifier.Meta)) !== 0;
    const text = shortcut ? undefined : combo.key.text;
    events.push(keyEvent(text === undefined ? "rawKeyDown" : "keyDown", combo.key, held, text));
    events.push(keyEvent("keyUp", combo.key, held));
  }
  for (const m of [...combo.modifiers].reverse()) {
    held &= ~bitOf(m);
    events.push(keyEvent("keyUp", m, held));
  }
  return events;
}

/** Modifier bitmask for a string like "ctrl+shift" (click modifiers). */
export function parseModifiers(spec: string | undefined): number {
  if (spec === undefined || spec.trim() === "") return 0;
  let mask = 0;
  for (const part of spec.split("+")) {
    const alias = MODIFIER_ALIASES[part.trim().toLowerCase()];
    if (!alias) throw new KeyParseError(`unknown modifier "${part}"; use ctrl, shift, alt or meta`);
    mask |= MODIFIER_KEYS[alias]!.bit;
  }
  return mask;
}
