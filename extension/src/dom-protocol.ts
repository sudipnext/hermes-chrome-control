// What the DOM driver (background) and the page agent (dom-agent.ts) exchange.
// Kept apart from dom-agent.ts so the background bundle doesn't pull in the agent.
import type { AXNode, Box } from "./ax-tree.js";

export interface DomFrame {
  nodes: AXNode[];
  /** Child frames by the id of their owner <iframe>; a string says why one isn't expanded. */
  frames: Array<[number, DomFrame | string]>;
}

export interface DomSnapshot {
  token: string;
  url: string;
  title: string;
  frame: DomFrame;
  boxes: Array<[number, Box | null]>;
  viewport: { width: number; height: number };
}

/** A failure the driver turns into a MethodError with this code. */
export interface AgentFailure {
  hermesError: "invalid" | "stale" | "sensitive" | "untrusted";
  message: string;
}

export interface PointOut {
  x: number;
  y: number;
  /** Something the agent should know (e.g. a canvas, a native <select>). */
  note?: string;
}

export interface KeyDef {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  text?: string;
  location?: number;
}

export interface KeyComboIn {
  modifiers: KeyDef[];
  modifierMask: number;
  key?: KeyDef;
}

export interface ClickIn {
  x: number;
  y: number;
  button: "left" | "right" | "middle";
  clickCount: number;
  modifierMask: number;
}

export interface DialogRecord {
  id: string;
  type: "alert" | "confirm" | "prompt";
  message: string;
  defaultPrompt?: string;
  url: string;
  /** What the page got back: "dismissed" (Cancel / null) or "accepted". */
  answer: "accepted" | "dismissed";
}

/** Event the MAIN-world dialog patch dispatches on window for this world to collect. */
export const DIALOG_EVENT = "hermes-dialog";
