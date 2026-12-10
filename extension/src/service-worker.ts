// Chrome background (MV3 service worker): the shared core with the CDP driver.
import { startBackground } from "./background.js";
import { CdpDriver } from "./cdp-driver.js";

startBackground(chrome, (ctx) => new CdpDriver(chrome, ctx));
