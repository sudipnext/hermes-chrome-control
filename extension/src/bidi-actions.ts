// WebDriver BiDi input actions (input.performActions) for Firefox's trusted
// mode: the same clicks, drags, wheel scrolls and key presses Chrome sends
// over CDP. Coordinates are CSS pixels of the tab's viewport.
import type { BidiSourceActions, KeyCombo, KeyDefinition, MouseButton } from "@hermes-chrome-control/shared";

/** WebDriver's key values for keys that type no character (WebDriver spec, "keyboard actions"). */
const SPECIAL_KEYS: Record<string, string> = {
  Cancel: "\uE001",
  Help: "\uE002",
  Backspace: "\uE003",
  Tab: "\uE004",
  Clear: "\uE005",
  Enter: "\uE007",
  Shift: "\uE008",
  Control: "\uE009",
  Alt: "\uE00A",
  Pause: "\uE00B",
  Escape: "\uE00C",
  PageUp: "\uE00E",
  PageDown: "\uE00F",
  End: "\uE010",
  Home: "\uE011",
  ArrowLeft: "\uE012",
  ArrowUp: "\uE013",
  ArrowRight: "\uE014",
  ArrowDown: "\uE015",
  Insert: "\uE016",
  Delete: "\uE017",
  Meta: "\uE03D",
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, String.fromCharCode(0xe031 + i)])),
};

/** The WebDriver key value for a key definition, or undefined for one WebDriver can't press. */
export function webdriverKey(def: KeyDefinition): string | undefined {
  const special = SPECIAL_KEYS[def.key];
  if (special) return special;
  if (def.key === " ") return " ";
  // Printable keys are their character.
  return [...def.key].length === 1 ? def.key : undefined;
}

const BUTTON_NUMBER: Record<MouseButton, number> = { left: 0, middle: 1, right: 2 };

const px = (n: number) => Math.round(n);
const pause = { type: "pause" };

function pointer(actions: Array<Record<string, unknown>>): BidiSourceActions {
  return { type: "pointer", id: "hermes-mouse", parameters: { pointerType: "mouse" }, actions };
}

/** Modifier keys held around pointer actions, aligned tick by tick. */
function withModifiers(modifiers: KeyDefinition[], pointerActions: Array<Record<string, unknown>>): BidiSourceActions[] {
  const keys = modifiers.map((m) => webdriverKey(m)).filter((k): k is string => k !== undefined);
  if (keys.length === 0) return [pointer(pointerActions)];
  const keyActions = [
    ...keys.map((value) => ({ type: "keyDown", value })),
    ...pointerActions.map(() => pause),
    ...[...keys].reverse().map((value) => ({ type: "keyUp", value })),
  ];
  const ptr = [...keys.map(() => pause), ...pointerActions, ...keys.map(() => pause)];
  return [{ type: "key", id: "hermes-keyboard", actions: keyActions }, pointer(ptr)];
}

export function clickActions(
  x: number,
  y: number,
  button: MouseButton,
  clickCount: number,
  modifiers: KeyDefinition[] = [],
): BidiSourceActions[] {
  const b = BUTTON_NUMBER[button];
  const presses: Array<Record<string, unknown>> = [];
  for (let n = 0; n < clickCount; n++) presses.push({ type: "pointerDown", button: b }, { type: "pointerUp", button: b });
  return withModifiers(modifiers, [{ type: "pointerMove", x: px(x), y: px(y), origin: "viewport" }, ...presses]);
}

export function moveActions(x: number, y: number): BidiSourceActions[] {
  return [pointer([{ type: "pointerMove", x: px(x), y: px(y), origin: "viewport" }])];
}

export function dragActions(from: { x: number; y: number }, to: { x: number; y: number }, steps: number): BidiSourceActions[] {
  const actions: Array<Record<string, unknown>> = [
    { type: "pointerMove", x: px(from.x), y: px(from.y), origin: "viewport" },
    { type: "pointerDown", button: 0 },
  ];
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    actions.push({
      type: "pointerMove",
      x: px(from.x + (to.x - from.x) * t),
      y: px(from.y + (to.y - from.y) * t),
      origin: "viewport",
    });
  }
  actions.push({ type: "pointerUp", button: 0 });
  return [pointer(actions)];
}

export function scrollActions(x: number, y: number, deltaX: number, deltaY: number): BidiSourceActions[] {
  return [
    {
      type: "wheel",
      id: "hermes-wheel",
      actions: [{ type: "scroll", x: px(x), y: px(y), deltaX: px(deltaX), deltaY: px(deltaY), origin: "viewport" }],
    },
  ];
}

/** Key combos ("ctrl+a Enter"): each modifier down, the key down/up, modifiers up. Throws for an unmappable key. */
export function keyActions(combos: KeyCombo[]): BidiSourceActions[] {
  const actions: Array<Record<string, unknown>> = [];
  const value = (def: KeyDefinition) => {
    const v = webdriverKey(def);
    if (v === undefined) throw new Error(`no WebDriver key for ${def.key}`);
    return v;
  };
  for (const combo of combos) {
    const mods = combo.modifiers.map(value);
    for (const m of mods) actions.push({ type: "keyDown", value: m });
    if (combo.key) {
      const k = value(combo.key);
      actions.push({ type: "keyDown", value: k }, { type: "keyUp", value: k });
    }
    for (const m of [...mods].reverse()) actions.push({ type: "keyUp", value: m });
  }
  return [{ type: "key", id: "hermes-keyboard", actions }];
}

/** Type text as key presses, one per character (code point); a line break presses Enter. */
export function typeActions(text: string): BidiSourceActions[] {
  const actions: Array<Record<string, unknown>> = [];
  for (const ch of text.replace(/\r\n?/g, "\n")) {
    const v = ch === "\n" ? SPECIAL_KEYS.Enter! : ch === "\t" ? SPECIAL_KEYS.Tab! : ch;
    actions.push({ type: "keyDown", value: v }, { type: "keyUp", value: v });
  }
  return [{ type: "key", id: "hermes-keyboard", actions }];
}
