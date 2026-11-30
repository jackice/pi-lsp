import { createRequire } from "node:module";
import type { AgentToolResult, Theme, ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";
import type { LspToolInput } from "./bridge.js";
import { toLspViewModel, type LspViewModelLike } from "../ui/adapter.js";
import { isRecord } from "../core/guards.js";

const require = createRequire(import.meta.url);
const STATE_KEY = Symbol.for("pi-lsp.renderer.view");

interface RenderContext {
  state: unknown;
}

interface RichView extends Component {
  setProps(props: { model: LspViewModelLike; expanded: boolean }): void;
  setTheme(theme: unknown): void;
  invalidate(): void;
}

interface PiUiModules {
  LspView: new (theme: unknown, props: { model: LspViewModelLike; expanded: boolean }) => RichView;
}

const TONE_TO_TOKEN = {
  text: "text",
  muted: "muted",
  accent: "accent",
  success: "success",
  warning: "warning",
  error: "error",
  border: "border",
  added: "success",
  removed: "error",
} as const;

interface CachedView {
  details: unknown;
  expanded: boolean;
  theme: unknown;
  view: RichView;
}

let modules: PiUiModules | null | undefined;

function loadModules(): PiUiModules | undefined {
  if (modules !== undefined) return modules ?? undefined;
  try {
    const views: unknown = require("@jackice/pi-ui/views/lsp");
    if (!hasLspView(views)) {
      modules = null;
      return undefined;
    }
    modules = { LspView: views.LspView };
    return modules;
  } catch {
    modules = null;
    return undefined;
  }
}

function hasLspView(value: unknown): value is { LspView: PiUiModules["LspView"] } {
  return typeof value === "object" && value !== null && typeof Reflect.get(value, "LspView") === "function";
}

function adaptTheme(theme: Theme): { fg(tone: string, text: string): string; bold(text: string): string } {
  return {
    fg(tone: string, text: string): string {
      const token = TONE_TO_TOKEN[tone as keyof typeof TONE_TO_TOKEN] ?? tone;
      try {
        return theme.fg(token as never, text);
      } catch {
        return text;
      }
    },
    bold(text: string): string {
      try {
        return theme.bold(text);
      } catch {
        return text;
      }
    },
  };
}

export function renderLspCall(args: LspToolInput, _theme: Theme, _context: RenderContext): Component {
  const target = args.file === undefined ? "" : ` ${args.file}`;
  const position = args.line === undefined ? "" : `:${args.line}${args.column === undefined ? "" : `:${args.column}`}`;
  return new Text(sanitize(`lsp ${args.action}${target}${position}`));
}

export function renderLspResult(
  result: AgentToolResult<unknown>,
  options: ToolRenderResultOptions,
  theme: Theme,
  context: RenderContext,
): Component {
  const text = textContent(result);
  const model = toLspViewModel(result.details);
  const loaded = model === undefined || uiForcedText(result.details) ? undefined : loadModules();
  if (model === undefined || loaded === undefined) return new Text(sanitize(text));
  const state = context.state;
  if (typeof state !== "object" || state === null) {
    return safeView(createView(loaded, theme, model, options.expanded), text);
  }
  const store = state as Record<symbol, CachedView | undefined>;
  const cached = store[STATE_KEY];
  if (cached !== undefined && cached.details === result.details && cached.theme === theme) {
    cached.view.setProps({ model, expanded: options.expanded });
    return safeView(cached.view, text);
  }
  const created = createView(loaded, theme, model, options.expanded);
  store[STATE_KEY] = { details: result.details, expanded: options.expanded, theme, view: created };
  return safeView(created, text);
}

function uiForcedText(details: unknown): boolean {
  return isRecord(details) && details.ui === "text";
}

function createView(
  loaded: PiUiModules,
  theme: Theme,
  model: LspViewModelLike,
  expanded: boolean,
): RichView {
  return new loaded.LspView(adaptTheme(theme), { model, expanded });
}

function safeView(view: RichView, fallbackText: string): Component {
  const fallback = new Text(sanitize(fallbackText));
  return {
    render(width: number): readonly string[] {
      try {
        return view.render(width);
      } catch {
        return fallback.render(width);
      }
    },
    invalidate(): void {
      view.invalidate();
    },
  };
}

function textContent(result: AgentToolResult<unknown>): string {
  const parts: string[] = [];
  for (const item of result.content) {
    if (item.type === "text") parts.push(item.text);
  }
  return parts.length === 0 ? "(no output)" : parts.join("\n");
}

function sanitize(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex -- 清除不可信 ANSI 控制序列
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, "")
    // eslint-disable-next-line no-control-regex -- 清除不可信控制字符
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "");
}
