import { NATIVE_HOST_NAME } from "@hermes-chrome-control/shared";
import { createHandlers, dispatch } from "./handlers.js";
import { NativeConnection } from "./native-connection.js";
import { TabController } from "./tabs.js";

const log = (...args: unknown[]) => console.log("[hermes]", ...args);

const handlers = createHandlers({
  version: chrome.runtime.getManifest().version,
  tabs: new TabController(chrome),
});

const connection = new NativeConnection({
  hostName: NATIVE_HOST_NAME,
  connect: (name) => chrome.runtime.connectNative(name),
  lastError: () => chrome.runtime.lastError?.message,
  log,
  onMessage: (message, port) => {
    void dispatch(handlers, message).then((response) => {
      if (!response) return;
      try {
        port.postMessage(response);
      } catch (err) {
        // The port closed while the handler ran; the requester gets
        // extension_disconnected from the host.
        log("could not post response", err);
      }
    });
  },
});

// An open native messaging port keeps the MV3 service worker alive, so one
// connection attempt per worker start is enough; the backoff loop handles drops.
connection.start();

chrome.runtime.onStartup.addListener(() => connection.start());
chrome.runtime.onInstalled.addListener(() => connection.start());
