import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createLspExtension } from "./pi/bridge.js";

export { createLspExtension, type LspExtensionOptions } from "./pi/bridge.js";

export default function lspExtension(pi: ExtensionAPI): void {
  createLspExtension()(pi);
}
