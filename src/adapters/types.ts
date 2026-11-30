import type { LanguageId, JsonValue } from "../config.js";

export interface LanguageAdapter {
  readonly id: LanguageId;
  readonly extensions: readonly string[];
  readonly rootMarkers: readonly string[];
  readonly defaultCommand: readonly string[];
  readonly alternativeCommands?: readonly (readonly string[])[];
  readonly initializationOptions?: JsonValue;
  /** 以 header 文本判断 workspace 根；缺省用第一个 marker。 */
  readonly workspaceMarker?: (content: string) => boolean;
  readonly lowestServerJava?: number;
}
