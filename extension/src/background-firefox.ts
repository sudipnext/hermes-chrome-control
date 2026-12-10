// Firefox background (MV3 event page): the shared core with the DOM driver.
// Firefox exposes the promise-based API as `browser` (and `chrome` too).
import { startBackground, type ExtensionApi } from "./background.js";
import { DomDriver, type DomDriverApi } from "./dom-driver.js";

declare const browser: ExtensionApi | undefined;
const api: ExtensionApi = typeof browser !== "undefined" ? browser : chrome;

startBackground(api, (ctx) => new DomDriver(api as unknown as DomDriverApi, ctx));
