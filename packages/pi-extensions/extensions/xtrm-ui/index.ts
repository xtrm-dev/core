/**
 * XTRM-owned Pi chrome, themes, and native/external tool rendering.
 * custom-footer remains the sole footer owner.
 */

import type {
  BashToolDetails,
  EditToolDetails,
  ExtensionAPI,
  ExtensionContext,
  FindToolDetails,
  GrepToolDetails,
  LsToolDetails,
  ReadToolDetails,
} from "@earendil-works/pi-coding-agent";
import {
  CustomEditor,
  createBashTool,
  createEditTool,
  createFindTool,
  createGrepTool,
  createLsTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-coding-agent";
import { Box, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanOutputLines,
  countPrefixedItems,
  createUnifiedLineDiff,
  diffStats,
  formatDuration,
  joinCompactMeta,
  joinMeta,
  lineCount,
  previewLines,
  renderRichDiffPreview,
  TOOL_ROW_MARKER,
  shortenCommand,
  shortenPath,
} from "./format";
import { classifyAssistant, currentGroupHasMembers, noteBoundary, noteCarrier, noteSetExpanded, setAgentRunning } from "./tool-groups";
import { NOT_GROUPED, renderGroupedTool, routeGroupedMouse, settleLiveGroup, type GroupedTool, type GroupViewOptions } from "./tool-group-view";

// ============================================================================
// Types
// ============================================================================

export type XtrmThemeName = "xtrm-dark" | "xtrm-light";
export type XtrmResolvedThemeName = XtrmThemeName | "xtrm-dark-flattools" | "xtrm-light-flattools";
export type XtrmDensity = "compact" | "comfortable";

export interface XtrmUiPrefs {
  themeName: XtrmThemeName;
  density: XtrmDensity;
  showHeader: boolean;
  forceTheme: boolean;
  toolRowBg: boolean;
  commandPreviewLines: number;
  resultPreviewLines: number;
  diffPreviewLines: number;
  extPreviewLines: number;
  extNoCompact: boolean;
  ultracompact: boolean;
  foldTools: boolean;
}

// ============================================================================
// Defaults
// ============================================================================

export const XTRM_UI_PREFS_ENTRY = "xtrm-ui-prefs";

export const DEFAULT_PREFS: XtrmUiPrefs = {
  themeName: "xtrm-dark",
  density: "compact",
  showHeader: true,
  forceTheme: true,
  toolRowBg: false,
  commandPreviewLines: 4,
  resultPreviewLines: 6,
  diffPreviewLines: 18,
  extPreviewLines: 6,
  extNoCompact: false,
  ultracompact: true,
  foldTools: true,
};

/** Collapsed command/code lines before the hidden-count line. Agent context is
 * never capped — this is display only; the model still receives full args. */
export const DEFAULT_COMMAND_PREVIEW_LINES = 4;


// ============================================================================
// Preferences
// ============================================================================

type MaybeCustomEntry = {
  type?: string;
  customType?: string;
  data?: unknown;
};

export function normalizePrefs(input: unknown, base: XtrmUiPrefs = DEFAULT_PREFS): XtrmUiPrefs {
  if (!input || typeof input !== "object") return { ...base };
  const source = input as Partial<XtrmUiPrefs>;
  // Persisted prefs may still hold retired theme names; compare the raw value.
  const themeName: unknown = (input as { themeName?: unknown }).themeName;
  const lightTheme = themeName === "xtrm-light"
    || themeName === "xtrm-light-flattools"
    || themeName === "pidex-light"
    || themeName === "pidex-light-flattools";
  return {
    themeName: lightTheme ? "xtrm-light" : "xtrm-dark",
    density: source.density === "comfortable" ? "comfortable" : "compact",
    showHeader: source.showHeader ?? DEFAULT_PREFS.showHeader,
    forceTheme: source.forceTheme ?? DEFAULT_PREFS.forceTheme,
    toolRowBg: source.toolRowBg ?? DEFAULT_PREFS.toolRowBg,
    commandPreviewLines: normalizeCappedLines(source.commandPreviewLines, base.commandPreviewLines, 20),
    resultPreviewLines: normalizeCappedLines((source as { resultPreviewLines?: unknown }).resultPreviewLines, base.resultPreviewLines, 50),
    diffPreviewLines: normalizeCappedLines((source as { diffPreviewLines?: unknown }).diffPreviewLines, base.diffPreviewLines, 50),
    extPreviewLines: normalizeCappedLines((source as { extPreviewLines?: unknown }).extPreviewLines, base.extPreviewLines, 50),
    extNoCompact: source.extNoCompact ?? DEFAULT_PREFS.extNoCompact,
    ultracompact: typeof (source as { ultracompact?: unknown }).ultracompact === "boolean"
      ? (source as { ultracompact: boolean }).ultracompact
      : base.ultracompact,
    foldTools: typeof (source as { foldTools?: unknown }).foldTools === "boolean"
      ? (source as { foldTools: boolean }).foldTools
      : base.foldTools,
  };
}

function normalizeCappedLines(value: unknown, fallback: number, max: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback;
  return Math.min(max, Math.max(1, n));
}

/** Machine-global xtrm-ui defaults from `~/.pi/settings.json` (`xtrmUi` key).
 * Session entries win; globals beat built-ins. Fail-open: a missing or
 * broken settings file changes nothing. */
export function readGlobalXtrmUi(settingsPath?: string): Partial<XtrmUiPrefs> {
  try {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
    const raw = readFileSync(settingsPath ?? join(home, ".pi", "settings.json"), "utf8");
    const parsed = JSON.parse(raw) as { xtrmUi?: unknown };
    return typeof parsed.xtrmUi === "object" && parsed.xtrmUi !== null
      ? parsed.xtrmUi as Partial<XtrmUiPrefs>
      : {};
  } catch {
    return {};
  }
}

function loadPrefs(entries: ReadonlyArray<MaybeCustomEntry>): XtrmUiPrefs {
  const base: XtrmUiPrefs = { ...DEFAULT_PREFS, ...readGlobalXtrmUi() };
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.type === "custom" && entry.customType === XTRM_UI_PREFS_ENTRY) {
      return normalizePrefs(entry.data, base);
    }
  }
  return base;
}

function persistPrefs(pi: ExtensionAPI, prefs: XtrmUiPrefs): void {
  pi.appendEntry(XTRM_UI_PREFS_ENTRY, prefs);
}


// ============================================================================
// Thinking Chrome
// ============================================================================

type AssistantMessageComponentCtor = {
	prototype: {
		updateContent?: (message: AssistantMessageLike, isStreaming?: boolean) => void;
	};
};

type AssistantContentBlock = { type?: string; thinking?: string; text?: string };
type AssistantMessageLike = { content?: AssistantContentBlock[] };
type PatchableAssistantMessage = {
	hideThinkingBlock?: boolean;
	hiddenThinkingLabel?: string;
	lastMessage?: AssistantMessageLike;
	updateContent?: (message: AssistantMessageLike, isStreaming?: boolean) => void;
};

const PATCHED_ASSISTANT_MESSAGE = "__xtrmUiThinkingPreview5";
const ORIGINAL_ASSISTANT_UPDATE = "__xtrmUiThinkingPreviewOriginalUpdate";
const THINKING_PREVIEW_PATCH_VERSION = 12;

// The recap preserves awareness of the model's activity; it does not compete
// with the answer. One clause, then stop (the ellipsis keeps the cut honest).
const THINKING_RECAP_MAX = 64;

/** Minimal theme surface used to style the thinking rows. */
export interface ThinkingRowStyle {
	/** Label span: one step brighter than the recap. */
	label: (text: string) => string;
	/** Recap span (italic in the collapsed row). */
	recap: (text: string) => string;
	/** Field gap between label and recap. */
	sep: string;
}

/** The theme surface the row styles need. Pi's `Theme` satisfies it. */
export interface ThinkingThemeLike {
	fg(color: string, text: string): string;
	italic(text: string): string;
	bold(text: string): string;
}

/** Lazy theme source: read at render time so a theme change reaches rows whose
 *  style object was installed once per process. */
let activeThemeProvider: (() => ThinkingThemeLike | undefined) | null = null;
/**
 * Last theme object seen from an extension context. The prototype patches are
 * installed once per process and survive `/reload`; a patch installed by an
 * earlier module instance keeps its own closure, so it may never see the new
 * provider. The snapshot keeps those rows styled instead of silently falling
 * back to plain text.
 */
let activeThemeSnapshot: ThinkingThemeLike | undefined;

export function setActiveThemeProvider(provider: (() => ThinkingThemeLike | undefined) | null): void {
	activeThemeProvider = provider;
}

/** Drop both bindings. Test seam: production keeps the snapshot across reloads. */
export function resetThemeBinding(): void {
	activeThemeProvider = null;
	activeThemeSnapshot = undefined;
}

/** Record the live theme from an extension context. Safe to call often. */
export function rememberTheme(
	ctx: { ui?: { theme?: ThinkingThemeLike } } | undefined,
): void {
	try {
		const theme = ctx?.ui?.theme;
		if (!theme) return;
		activeThemeSnapshot = theme;
		setActiveThemeProvider(() => ctx?.ui?.theme);
		// A theme switch reaches every row through the lazy binding; the working
		// row carries no frames, so there is nothing to re-apply here.
	} catch {
		// A theme that is not initialized yet is not an error: the next context
		// records it.
	}
}

/** The theme for rows rendered outside a component callback. */
export function activeTheme(): ThinkingThemeLike | undefined {
	try {
		return activeThemeProvider?.() ?? activeThemeSnapshot;
	} catch {
		return activeThemeSnapshot;
	}
}

/**
 * Bold/italic through the theme's ANSI path.
 *
 * `theme.bold()` and `theme.italic()` delegate to chalk, which returns plain
 * text when chalk has no colour level — while `theme.fg()` still emits escapes,
 * so weight and italics silently disappear. `Theme.style()` builds the SGR
 * itself (the same path pi's own renderer uses), so it is the dependable route.
 * Stub themes in tests expose only fg/bold/italic, hence the fallback.
 */
export function styledText(
	theme: any,
	token: string | undefined,
	text: string,
	attrs: { bold?: boolean; italic?: boolean } = { bold: true },
): string {
	if (typeof theme?.style === "function") {
		return theme.style(text, token ? { ...attrs, fg: token } : attrs);
	}
	// Stub path: attributes first, colour outside (matches pi's own nesting).
	let styled = text;
	if (attrs.bold && typeof theme?.bold === "function") styled = theme.bold(styled);
	if (attrs.italic && typeof theme?.italic === "function") styled = theme.italic(styled);
	return token ? theme.fg(token, styled) : styled;
}

/**
 * Cuts a clause at a word boundary and marks the cut with "…". A fragment
 * shorter than 40% of the budget is rejected in favour of the raw cut, so the
 * recap never ends in one stray syllable.
 */
export function truncateClause(text: string, max: number): string {
	if (text.length <= max) return text;
	const budget = Math.max(0, max - 1);
	const cut = text.slice(0, budget);
	// Prefer any complete word; only an unbroken long token gets cut mid-way.
	const boundary = cut.lastIndexOf(" ");
	const body = boundary > 0 ? cut.slice(0, boundary) : cut;
	return `${body.trimEnd()}…`;
}

/**
 * One-line recap of a thinking block: the first substantive line, stripped of
 * markdown emphasis and list markers, whitespace-collapsed and truncated.
 * Fragments (a stray `**The**` or a one-word line) are skipped in favor of the
 * first line with real content.
 */
export function buildThinkingRecap(thinking: string, fallback = "Thinking..."): string {
	const cleaned = thinking
		.split("\n")
		.map((line) =>
			stripAnsi(line)
				.replace(/^#{1,6}\s+/, "")
				.replace(/\*\*([^*]+)\*\*/g, "$1")
				.replace(/\*([^*]+)\*/g, "$1")
				.replace(/`([^`]+)`/g, "$1")
				.replace(/^[-*+:]\s*/, "")
				.replace(/\s+/g, " ")
				.replace(/:$/, "")
				.trim(),
		)
		.filter((line) => line.length > 0);
	const source = cleaned.find((line) => line.length >= 20) ?? cleaned[0] ?? fallback;
	if (!source) return fallback;
	return truncateClause(source, THINKING_RECAP_MAX);
}

/**
 * A thinking row is injected as a text block, and pi trims every text block
 * before rendering it (`new Markdown(content.text.trim(), …)`). A plain leading
 * space is therefore stripped from the first line, so the indent is anchored on
 * a zero-width space: `trim()` does not treat it as whitespace, and it adds no
 * visible width. The row then carries ONE indent column; pi's markdown padding
 * (`outputPad = 1`) supplies the second, which puts the row on the same column
 * as a self-rendered tool row (two spaces, no markdown padding). No double
 * indent: alignAssistantLines leaves anchored lines where they are.
 */
export const INDENT_ANCHOR = "\u200b";
const INDENT = `${INDENT_ANCHOR} `;

/** Collapsed row: label, then one clause. No character count and no inline
 *  shortcut: the row carries activity, not bookkeeping. Ctrl+T keeps its
 *  global meaning (pi's thinking toggle) and is documented in /xtrm-ui. */
export function buildCollapsedThinkingRow(recap: string, style: ThinkingRowStyle): string {
	const label = `${INDENT}${style.label(THINKING_ROW_LABEL)}`;
	return recap ? `${label}${style.sep}${style.recap(recap)}` : label;
}

/** Expanded block: indented label row, then the traced body, indented to the
 *  same column. The collapse shortcut is discoverable, not repeated inline. */
export function buildExpandedThinkingBlock(thinking: string, style: ThinkingRowStyle): string {
	const body = thinking
		.trim()
		.split("\n")
		.map((line) => (line.length > 0 ? `${INDENT}${line}` : line))
		.join("\n");
	return `${INDENT}${style.label(THINKING_ROW_LABEL)}\n\n${style.recap(body)}`;
}

/** Collapsed thinking-row style: label at the secondary level, recap one step
 *  back and italic. Theme tokens, resolved per render — a theme change reaches
 *  rows installed before the switch. */
export function collapsedThinkingStyle(getTheme: () => ThinkingThemeLike | undefined): ThinkingRowStyle {
	const plain = (text: string) => text;
	return {
		label: (text) => {
			const theme = getTheme();
			return theme ? theme.fg("muted", text) : plain(text);
		},
		recap: (text) => {
			const theme = getTheme();
			return theme ? styledText(theme, "thinkingText", text, { italic: true }) : plain(text);
		},
		sep: "  ",
	};
}

/** Expanded thinking-block style: bold label, trace at the thinking level. */
export function expandedThinkingStyle(getTheme: () => ThinkingThemeLike | undefined): ThinkingRowStyle {
	const plain = (text: string) => text;
	return {
		label: (text) => {
			const theme = getTheme();
			return theme ? styledText(theme, "muted", text) : plain(text);
		},
		recap: (text) => {
			const theme = getTheme();
			return theme ? theme.fg("thinkingText", text) : plain(text);
		},
		sep: "  ",
	};
}

const THINKING_ROW_LABEL = "Thinking...";
// Pi's renderer reserves ~9-12 visible columns for the terminal-integration
// (OSC133) zone markers on the final content line; subtract so the row fits.
const THINKING_ROW_WIDTH_MARGIN = 12;

/** Raw row offset for a given visible-character index (skips ANSI escapes). */
function rawOffsetForVisibleIndex(row: string, visibleIndex: number): number {
	let visible = 0;
	for (let i = 0; i < row.length; i++) {
		if (row[i] === "\x1b") {
			const match = row.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
			if (match) {
				i += match[0].length - 1;
				continue;
			}
		}
		if (visible === visibleIndex) return i;
		// The indent anchor is zero-width: counting it would shift every index
		// by one and slice into an SGR run.
		if (row[i] === "\u200b") continue;
		visible += visibleWidth(row[i]) || 1;
	}
	return row.length;
}

/**
 * Keeps a collapsed thinking row on ONE line at the given render width. With
 * no hint to protect, the row truncates as a whole: a narrow terminal shortens
 * the clause instead of dropping the label. Non-row markdown passes through.
 */
export function fitThinkingRowToWidth(row: string, availableWidth: number | undefined): string {
	if (!availableWidth || availableWidth <= 0) return row;
	if (!row.includes(THINKING_ROW_LABEL) || row.includes("\n")) return row;
	// The row opens with the zero-width indent anchor; ignore it when
	// deciding whether this is a thinking row at all.
	const plain = stripAnsi(row).replace(/^\u200b/, "");
	if (!plain.trimStart().startsWith(THINKING_ROW_LABEL)) return row;
	const width = Math.max(8, availableWidth - THINKING_ROW_WIDTH_MARGIN);
	if (visibleWidth(plain) <= width) return row;

	// Keep the label and its gap, cut the recap as a clause so the row ends in
	// "..." at a word boundary instead of losing the last syllable. There is no
	// trailing metadata to protect: the row is label + clause only.
	const labelEnd = plain.indexOf(THINKING_ROW_LABEL) + THINKING_ROW_LABEL.length;
	// The gap is everything between the label and the first recap word: spaces
	// and the separator dot, so the clause is cut instead of the separator.
	const gap = plain.slice(labelEnd).match(/^[^A-Za-z0-9]*/)?.[0] ?? "";
	const recapStartVisible = labelEnd + gap.length;
	const recapStartRaw = rawOffsetForVisibleIndex(row, recapStartVisible);
	const head = row.slice(0, recapStartRaw);
	const recapRaw = row.slice(recapStartRaw);
	const budget = width - recapStartVisible;
	if (budget < 8) return truncateToWidth(row, width);
	const colorPrefix = recapRaw.match(/^(\x1b\[[0-9;?]{0,20}m){1,50}/)?.[0] ?? "";
	const colorSuffix = recapRaw.match(/(\x1b\[[0-9;?]{0,20}m){1,50}$/)?.[0] ?? "";
	return head + colorPrefix + truncateClause(stripAnsi(recapRaw).replace(/(\x1b\[[0-9;?]{0,20}m){1,50}$/g, "").trimEnd(), budget) + colorSuffix;
}

function maybeFileUrlToPath(value: string): string {
	return value.startsWith("file:") ? fileURLToPath(value) : value;
}

export function piRuntimeEntryForCliPath(cliPath: string): string | undefined {
	if (cliPath.endsWith("/dist/bundle/cli.js")) return join(dirname(cliPath), "index.js");
	if (cliPath.endsWith("/dist/cli.js")) return join(dirname(cliPath), "index.js");
	return undefined;
}

function resolvePiCodingAgentEntryPath(): string {
	const candidates: string[] = [];

	const argvPath = process.argv[1];
	if (argvPath && existsSync(argvPath)) {
		const runtimeEntry = piRuntimeEntryForCliPath(realpathSync(argvPath));
		if (runtimeEntry) candidates.push(runtimeEntry);
	}

	const globalDist = join(
		dirname(process.execPath),
		"..",
		"lib",
		"node_modules",
		"@earendil-works",
		"pi-coding-agent",
		"dist",
	);
	candidates.push(join(globalDist, "bundle", "index.js"), join(globalDist, "index.js"));

	try {
		candidates.push(maybeFileUrlToPath(import.meta.resolve("@earendil-works/pi-coding-agent")));
	} catch {}

	const entryPath = candidates.find((candidate) => existsSync(candidate));
	if (!entryPath) throw new Error("Could not resolve active pi-coding-agent runtime entry path");
	return entryPath;
}

// Pi's initial hideThinkingBlock is false (thinking expanded). We default to
// compact previews until the user toggles; once a real toggle is visible
// (a component with hideThinkingBlock === true), follow pi's toggle exactly.
// The latch is process-lifetime module state (pi caches the extension factory
// per process); session_start resets it per session (xtrm-6ggil). The patch
// factory takes the holder as a parameter so tests run with an isolated latch.
export type ThinkingToggleLatch = { followsToggle: boolean };
const thinkingToggleLatch: ThinkingToggleLatch = { followsToggle: false };

/**
 * Wraps AssistantMessageComponent.updateContent so thinking blocks render as
 * XTRM preview rows. Exported for unit tests: pass the original updateContent,
 * a collapsed style, and (optionally) an isolated latch and expanded style.
 */
export function createPatchedUpdateContent(
	updateContent: (message: AssistantMessageLike, isStreaming?: boolean) => void,
	collapsedStyle: ThinkingRowStyle,
	latch: ThinkingToggleLatch = thinkingToggleLatch,
	expandedStyle: ThinkingRowStyle = collapsedStyle,
): (this: PatchableAssistantMessage, message: AssistantMessageLike, isStreaming?: boolean) => void {
	// pi passes isStreaming here and nowhere else: the fold reads it off the
	// component to keep a thinking step inside its group. Undefined keeps pi's default.
	return function patchedUpdateContent(this: PatchableAssistantMessage, message: AssistantMessageLike, isStreaming?: boolean) {
		const blocks = message.content;
		// Folded tool groups: once the reply has text, its thinking is not drawn.
		// Thinking shows only as a sign of life (a turn's first step before any
		// call or text, or `thinking` on a group's summary line).
		if (Array.isArray(blocks) && activeFoldTools()
			&& blocks.some((block) => block.type === "text" && block.text?.trim())
			&& blocks.some((block) => block.type === "thinking")) {
			updateContent.call(this, { ...message, content: blocks.filter((block) => block.type !== "thinking") }, isStreaming);
			this.lastMessage = message;
			return;
		}
		if (Array.isArray(blocks)) {
			const hasThinking = blocks.some((block) => block.type === "thinking" && block.thinking?.trim());
			if (hasThinking) {
				if (this.hideThinkingBlock) latch.followsToggle = true;
				const compact = this.hideThinkingBlock === true || !latch.followsToggle;
				const content = blocks.flatMap((block, index) => {
					if (block.type !== "thinking" || !block.thinking?.trim()) return [block];
					const row = compact
						? buildCollapsedThinkingRow(buildThinkingRecap(block.thinking), collapsedStyle)
						: buildExpandedThinkingBlock(block.thinking, expandedStyle);
					// Text blocks render even when pi's hideThinkingBlock branch is
					// active (a "thinking" block would be swallowed and replaced by the
					// empty hidden label). Append an invisible single-line block (a
					// zero-width space survives pi's text trim and renders as a blank
					// line) when a visible text/thinking block follows — mirroring pi's
					// Spacer(1) after thinking runs; none before tool-call blocks.
					const hasVisibleAfter = blocks
						.slice(index + 1)
						.some((c) => (c.type === "text" && c.text?.trim()) || (c.type === "thinking" && c.thinking?.trim()));
					return hasVisibleAfter
						? [{ type: "text", text: row }, { type: "text", text: "\u200b" }]
						: [{ type: "text", text: row }];
				});
				updateContent.call(this, { ...message, content }, isStreaming);
				// Pi stores lastMessage and re-renders from it in
				// setHideThinkingBlock()/invalidate()/setHiddenThinkingLabel().
				// Restore the RAW message so those re-renders re-enter this patch
				// with the original thinking blocks; otherwise the toggle renders
				// the already-converted rows and existing thinking rows never flip.
				this.lastMessage = message;
				return;
			}
		}
		updateContent.call(this, message, isStreaming);
	};
}

export function selectPatchBase<T>(
  current: T | undefined,
  installedVersion: number | boolean | undefined,
  targetVersion: number,
  original: T | undefined,
  patchName: string,
): T | undefined {
  if (!current || installedVersion === targetVersion) return undefined;
  if (installedVersion !== undefined && !original) {
    throw new Error(`${patchName} was installed by a legacy version; restart pi before upgrading`);
  }
  return original ?? current;
}

async function installThinkingPreviewPatch(): Promise<void> {
	const entryPath = resolvePiCodingAgentEntryPath();
	const mod = await import(pathToFileURL(entryPath).href) as {
		AssistantMessageComponent?: AssistantMessageComponentCtor;
	};
	// Collapsed rows: label at the secondary level, italic recap one step back.
	// The theme resolves lazily per call, so a theme change (or a late
	// session_start) reaches the installed patch without reinstalling it.
	const collapsed = collapsedThinkingStyle(activeTheme);
	const expanded = expandedThinkingStyle(activeTheme);
	const proto = mod.AssistantMessageComponent?.prototype as
		| (AssistantMessageComponentCtor["prototype"] & {
			[PATCHED_ASSISTANT_MESSAGE]?: number | boolean;
			[ORIGINAL_ASSISTANT_UPDATE]?: (message: AssistantMessageLike) => void;
		})
		| undefined;
	if (!proto) return;

	const updateContent = selectPatchBase(
		proto.updateContent,
		proto[PATCHED_ASSISTANT_MESSAGE],
		THINKING_PREVIEW_PATCH_VERSION,
		proto[ORIGINAL_ASSISTANT_UPDATE],
		"xtrm-ui thinking preview patch",
	);
	if (!updateContent) return;
	proto[ORIGINAL_ASSISTANT_UPDATE] ??= updateContent;
	proto.updateContent = createPatchedUpdateContent(updateContent, collapsed, thinkingToggleLatch, expanded);
	proto[PATCHED_ASSISTANT_MESSAGE] = THINKING_PREVIEW_PATCH_VERSION;
}

/**
 * Once-per-process warning for a prototype-patch install that still fails at
 * session_start. With a TUI the caller passes a `ctx.ui.notify` sink: a raw
 * stderr write inside a TUI process paints over Pi's differential render and
 * strands the line between the chat and the editor (measured in the
 * specialists loader warnings, same defect class). Without a UI (headless,
 * print, RPC) there is no screen to corrupt, so stderr remains the fallback.
 * A throwing notify falls through to stderr rather than swallowing the signal.
 *
 * Factory-shaped for unit-test isolation, mirroring
 * createThinkingPreviewInstallState below: each warner carries its own latch.
 *
 * @internal — exported for unit tests only. Do not import from downstream.
 */
export function createRetryFailureWarner(): (
  error: unknown,
  label: string,
  notify?: (line: string) => void,
) => void {
  let warned = false;
  return (error, label, notify) => {
    if (warned) return;
    warned = true;
    const message = error instanceof Error ? error.message : String(error);
    const line = `[xtrm-ui] ${label} install still failing at session_start: ${message.slice(0, 300)}`;
    if (notify) {
      try {
        notify(line);
        return;
      } catch {
        // fall through to stderr — never lose the only signal we have
      }
    }
    process.stderr.write(`${line}\n`);
  };
}

// One warner per install site: a shared latch would let the first site's
// warning silently swallow the second site's distinct failure (and label).
const warnThinkingPreviewRetryFailedOnce = createRetryFailureWarner();
const warnExternalToolRetryFailedOnce = createRetryFailureWarner();

/**
 * Single-flight wrapper around the thinking-preview prototype patch install.
 * The extension factory runs during Pi's resource loading, BEFORE the TUI
 * controller constructor calls initTheme(); the theme module (theme.js)
 * exports a Proxy that throws "Theme not initialized" until then, so the
 * factory-time attempt can fail. session_start fires after the controller is
 * constructed, so awaiting ensureInstalled() there retries a failed install
 * before the first assistant message renders (xtrm-3tus9). Exported for unit
 * tests: pass an install function and an isolated state holder.
 *
 * @internal — factored out and exported for unit-test isolation only.
 * `handlers.test.ts` constructs isolated install states per test to avoid
 * process-lifetime state bleed. Not part of the public extension API and
 * not intended for use outside this package's tests. Do not import from
 * downstream extensions.
 */
export function createThinkingPreviewInstallState(install: () => Promise<void>): {
  ensureInstalled: () => Promise<void>;
  isInstalled: () => boolean;
} {
  let installed = false;
  let current: Promise<void> | null = null;
  return {
    ensureInstalled() {
      if (installed) return Promise.resolve();
      if (current) return current;
      current = install().then(
        () => {
          installed = true;
          current = null;
        },
        (error: unknown) => {
          current = null;
          throw error;
        },
      );
      return current;
    },
    isInstalled: () => installed,
  };
}

type ToolExecutionComponentCtor = {
  prototype: {
    getRenderShell?: () => "default" | "self";
    hasRendererDefinition?: () => boolean;
    render?: (width: number) => string[];
    handleMouse?: (event: ToolMouseEvent) => unknown;
    setExpanded?: (expanded: boolean) => void;
  };
};

type ToolMouseEvent = { type?: string; button?: string };
type ClickableToolRow = {
  toolName?: string;
  expanded?: boolean;
  setExpanded?: (expanded: boolean) => void;
  updateDisplay?: () => void;
};

type PatchableToolExecutionComponent = {
  toolName?: string;
  args?: unknown;
  result?: { content?: Array<{ type: string; text?: string }>; details?: unknown; isError?: boolean; durationMs?: number };
  expanded?: boolean;
  isPartial?: boolean;
  hasRendererDefinition?: () => boolean;
  __xtrmExternalStartedAt?: number;
  __xtrmExternalDurationMs?: number;
};

type ExternalToolFrameKind = "serena" | "gitnexus" | "structured" | "process" | "external";

// Bump this on EVERY change to patchedRender/patchedGetRenderShell: a reload
// keeps the prototype (and its marker), so an unchanged version leaves the
// OLD closure installed and the fix silently absent (CORE-2358).
const PATCHED_EXTERNAL_TOOL_FRAME = "__xtrmUiExternalToolFrame";
const ORIGINAL_EXTERNAL_RENDER = "__xtrmUiExternalToolFrameOriginalRender";
const ORIGINAL_EXTERNAL_GET_RENDER_SHELL = "__xtrmUiExternalToolFrameOriginalGetRenderShell";
const ORIGINAL_EXTERNAL_HANDLE_MOUSE = "__xtrmUiExternalToolFrameOriginalHandleMouse";
const ORIGINAL_EXTERNAL_SET_EXPANDED = "__xtrmUiExternalToolFrameOriginalSetExpanded";
// Message-component render wrappers for tool folding; versioned with the frame.
const GROUP_BOUNDARY_PATCH = "__xtrmUiGroupBoundary";
const ORIGINAL_BOUNDARY_RENDER = "__xtrmUiGroupBoundaryOriginalRender";
const EXTERNAL_TOOL_FRAME_PATCH_VERSION = 57;
const ANSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

// XTRM extension rows render through the active theme (tokens only). The
// provider used to carry a violet accent; section 2 of the design contract
// removed hue from every structural surface, so the identifier sits at the
// tool-name level like a native row.

function trFg(theme: ThinkingThemeLike | undefined, token: string, text: string): string {
  return theme ? theme.fg(token, text) : text;
}

function trBold(theme: ThinkingThemeLike | undefined, text: string): string {
  return theme ? styledText(theme, undefined, text) : text;
}

function trBoldFg(theme: ThinkingThemeLike | undefined, token: string, text: string): string {
  return theme ? styledText(theme, token, text) : text;
}

type ToolRowStatus = "pending" | "success" | "error";

/**
 * External tool row header in native tool style:
 *   ● used <Extension> <tool>
 *   - dot: structural marker, dim once the command succeeds
 *   - "used": bold action word
 *   - extension: tool-name level, bold
 *   - tool: secondary level, bold; dim until success
 * Failures swap the dot for `!`; the marker and the word `failed` carry the
 * brightest grayscale token, the header stays at the tool-name level.
 */
function externalToolHeaderLine(
  status: ToolRowStatus,
  provider: string,
  tool?: string,
): string {
  const theme = activeTheme();
  const isError = status === "error";
  // The dot is structural, dim like a native row's at every status.
  const dot = isError ? trFg(theme, "error", "!") : trFg(theme, "dim", "●");
  const ext = trBoldFg(theme, "toolTitle", provider);
  const toolToken = status === "pending" ? "dim" : "toolTitle";
  const toolName = tool ? ` ${trBoldFg(theme, toolToken, tool)}` : "";
  // The action word stays plain; the tool name alone is bold, so the eye lands
  // on what ran rather than on a wholly bold head.
  return `${dot} ${trFg(theme, "toolTitle", "used")} ${ext}${toolName}`;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

function isBlankRenderedLine(line: string): boolean {
  return stripAnsi(line).trim().length === 0;
}

function externalToolFrameKind(toolName: string | undefined): ExternalToolFrameKind | undefined {
  if (!toolName || XTRM_BUILTIN_TOOLS.has(toolName)) return undefined;
  if (toolName === "structured_return") return "structured";
  if (toolName === "process") return "process";
  if (toolName.startsWith("gitnexus_")) return "gitnexus";
  if (SERENA_COMPACT_TOOLS.has(toolName)) return "serena";
  return "external";
}

function getToolArgs(component: PatchableToolExecutionComponent): Record<string, unknown> {
  return component.args && typeof component.args === "object" && !Array.isArray(component.args)
    ? component.args as Record<string, unknown>
    : {};
}

function summarizeExternalToolPending(toolName: string | undefined, input: Record<string, unknown>): string {
  // Bare header doctrine (CORE-2358): the header is provider + tool, nothing
  // more. Subjects, commands and paths stay in the output, never the header.
  const name = toolName ?? "tool";
  if (name === "structured_return") return `${TOOL_ROW_MARKER} structured_return`;
  if (name === "process") return `${TOOL_ROW_MARKER} process`;
  return `${TOOL_ROW_MARKER} ${normalizeToolLabel(name)}`;
}

function collectResultTexts(component: PatchableToolExecutionComponent): string[] {
  return component.result?.content
    ?.filter((content) => content.type === "text" && typeof content.text === "string")
    .map((content) => content.text as string)
    .filter((text) => text.length > 0) ?? [];
}

function extractResultTextLines(component: PatchableToolExecutionComponent): string[] | undefined {
  // Join EVERY text block: codemode ships its result as a wrapper block
  // ("Script completed\nWall time …\nOutput:\n") plus the script output in
  // later blocks — first-block-only would render the wrapper and drop the
  // actual output. Blank seams from the join are filtered downstream.
  const texts = collectResultTexts(component);
  if (texts.length === 0) {
    return [summarizeExternalToolPending(component.toolName, getToolArgs(component))];
  }
  return texts.join("\n").split("\n");
}

/**
 * Result text without the pending-summary fallback. Code tools show their
 * program while waiting, so an empty or partial result must render as no
 * output — not as a `› tool` line the real output then visibly replaces
 * (the native-looking flash on slow code tools).
 */
function resultTextLinesOnly(component: PatchableToolExecutionComponent): string[] | undefined {
  const texts = collectResultTexts(component);
  return texts.length > 0 ? texts.join("\n").split("\n") : undefined;
}

// CORE-2358: the framed row must show what ran above the output — otherwise the
// operator never sees it. Generic rule, no per-tool list: any external tool
// carrying its program in a `code` string arg (python, codemode-style) gets
// the preview. Codemode included: its Pi core renderer is shadowed by this
// frame exactly like python's was.
export function externalToolCodePreview(toolName: string | undefined, args: Record<string, unknown>): string[] | undefined {
  const code = args.code;
  if (typeof code !== "string" || code.trim().length === 0) return undefined;
  return code.split("\n");
}

export function externalToolContentLines(
  component: PatchableToolExecutionComponent,
  rendered: string[],
  expanded = false,
  codeCap: number = DEFAULT_COMMAND_PREVIEW_LINES,
): string[] {
  const preview = externalToolCodePreview(component.toolName, getToolArgs(component));
  if (!preview) return extractResultTextLines(component) ?? rendered;
  // Pending: the program is the content. Resolved: program above output.
  // Collapsed: the header carries line 1, the body shows lines 2..codeCap
  // plus a ` … +N lines` count (same shape as the bash frame), no expand
  // hint — the footer already carries it. The result tail is intentionally
  // NOT capped here: the frame renderer caps code and result against
  // separate budgets, so execution never starves output (or vice versa).
  const cap = Math.max(1, Math.floor(codeCap));
  // Bash semantics: the header carries the first line (via callSummary),
  // so the body starts at the second — otherwise line 1 renders twice.
  const shown = expanded ? preview.slice(1) : preview.slice(1, cap);
  const tail = component.result ? (resultTextLinesOnly(component) ?? []) : [];
  // The tail stays plain: the frame renders it bash-style (muted └ tree,
  // toolOutput color), so dimming here would fight the output treatment.
  // Hidden counts the header line as shown (bash: hidden = total - cap).
  const hidden = preview.length - shown.length - 1;
  const count = !expanded && hidden > 0
    ? [`  ${trFg(activeTheme(), "dim", `+${hidden} ${hidden === 1 ? "line" : "lines"}`)}`]
    : [];
  const indentedCode = shown.map((l) => (l.length > 0 ? `  ${l}` : l));
  return [...indentedCode, ...count, ...tail];
}

export function collapsedExternalToolLines(contentLines: string[], expanded: boolean, resultCap: number = DEFAULT_PREFS.resultPreviewLines): string[] {
  if (expanded || contentLines.length <= resultCap) return contentLines;
  const hidden = contentLines.length - resultCap;
  return [
    ...contentLines.slice(0, resultCap),
    `  ${trFg(activeTheme(), "dim", `+${hidden} ${hidden === 1 ? "line" : "lines"}`)}`,
  ];
}

/**
 * Frames own their rows, so pi's result region never sees them: a click on a
 * framed tool row expands or collapses it, exactly as pi's own tool rows do
 * (`setExpanded`, the same field ctrl+o drives — ctrl+o keeps its global
 * meaning and still expands every row). Rows we do not frame fall through to
 * pi's handler untouched.
 */
export function externalToolRowClick(component: ClickableToolRow, event: ToolMouseEvent): boolean | undefined {
  if (event?.type !== "click" || event?.button !== "left") return undefined;
  if (!externalToolFrameKind(component.toolName)) return undefined;
  const next = !component.expanded;
  if (typeof component.setExpanded === "function") {
    component.setExpanded(next);
  } else {
    component.expanded = next;
    component.updateDisplay?.();
  }
  return true;
}

function externalToolProvider(kind: ExternalToolFrameKind, toolName?: string): string {
  if (kind === "serena") return "Serena";
  if (kind === "gitnexus") return "GitNexus";
  if (kind === "structured") return "structured_return";
  if (kind === "process") return "process";

  const separator = toolName?.indexOf("_") ?? -1;
  return separator > 0 ? toolName?.slice(0, separator) ?? "external" : normalizeToolLabel(toolName ?? "external");
}

function externalToolAction(kind: ExternalToolFrameKind, toolName?: string): string | undefined {
  if (!toolName || kind === "structured" || kind === "process") return undefined;
  if (kind === "gitnexus" && toolName.startsWith("gitnexus_")) return toolName.slice("gitnexus_".length);
  if (kind === "serena") return toolName;

  const separator = toolName.indexOf("_");
  return separator > 0 ? toolName.slice(separator + 1).replace(/^_+/u, "") : undefined;
}

function externalToolHeader(
  kind: ExternalToolFrameKind,
  toolName: string | undefined,
  firstLine: string,
  callSummary?: string,
): { provider: string; action?: string } {
  const bracketHeader = firstLine.match(/^(?:[•›●]\s+)?\[([A-Za-z][A-Za-z0-9 _-]{0,31})\](?:\s+(\S+))?/u);
  const markerHeader = firstLine.match(/^[•›●]\s+(\S+)(?:\s+(\S+))?/u);
  return {
    provider: bracketHeader?.[1] ?? externalToolProvider(kind, toolName),
    action: externalToolAction(kind, toolName) ?? bracketHeader?.[2] ?? markerHeader?.[2] ?? callSummary,
  };
}

export function renderExternalToolBackgroundLines(
  contentLines: string[],
  width: number,
  kind: ExternalToolFrameKind,
  expanded: boolean,
  toolName?: string,
  durationMs?: number,
  status: ToolRowStatus = "pending",
  bareHeader = false,
  resultCap: number = DEFAULT_PREFS.resultPreviewLines,
  callSummary?: string,
  codeCount = 0,
): string[] {
  let displayLines = contentLines;
  const raw = contentLines.length === 1 && codeCount === 0 ? contentLines[0]?.trim() : undefined;
  if (raw?.startsWith("{") || raw?.startsWith("[")) {
    try {
      displayLines = JSON.stringify(JSON.parse(raw), null, 2).split("\n");
    } catch {
      // Keep non-JSON output unchanged.
    }
  }

  const firstLine = displayLines[0] ?? "";
  const hasHeader = /^(?:[•›●]\s+)?\[[A-Za-z][A-Za-z0-9 _-]{0,31}\]/u.test(firstLine)
    || /^[•›●]\s+\S+/u.test(firstLine);
  // Bare header doctrine: provider + tool only. Otherwise an output first
  // line shaped like a header (`[X]`, `● word`) hijacks the header row.
  // Code tools always take the bare path: the first content line is program
  // text from args (never sniffable), with the first code line carried as
  // the header summary instead — a code line shaped like `[X]` must neither
  // hijack the header nor eat the payload slice below.
  const bare = bareHeader ? bareExternalToolHeader(kind, toolName) : undefined;
  const header = bareHeader && bare
    ? { provider: bare.provider, action: callSummary ?? bare.action }
    : externalToolHeader(kind, toolName, firstLine, callSummary);
  const payloadLines = hasHeader && !bareHeader ? displayLines.slice(1) : displayLines;
  const headerLine = externalToolHeaderLine(status, header.provider, header.action);
  // Code tools (codemode, python): the leading codeCount payload lines are
  // the executed program — outside the result budget. Collapsing caps the
  // result block only, so a long program never starves output to one line.
  const codeLines = codeCount > 0 ? payloadLines.slice(0, codeCount) : [];
  const resultLines = codeCount > 0 ? payloadLines.slice(codeCount) : payloadLines;
  displayLines = [headerLine, ...codeLines, ...resultLines];

  const renderedHeader = displayLines[0] ?? "";
  const visibleResult = expanded ? resultLines : resultLines.slice(0, resultCap);
  const visiblePayload = [...codeLines, ...visibleResult];
  const shown = visiblePayload.length;
  const total = payloadLines.length;
  const shownResult = visibleResult.length;
  const totalResult = resultLines.length;
  // Compact meta: a hidden-content indicator and the duration. Routine totals,
  // payload sizes and per-row Ctrl+O reminders are noise; the shortcut is
  // documented once, in /xtrm-ui.
  const hidden = Math.max(0, codeCount > 0 ? totalResult - shownResult : total - shown);
  const hiddenLabel = !expanded && hidden > 0 ? `+${hidden} ${hidden === 1 ? "line" : "lines"}` : undefined;
  const footerMeta = joinMeta([hiddenLabel, durationMs != null && durationMs >= 1000 ? formatDuration(durationMs) : undefined]);
  const renderWidth = Math.max(8, width);
  // Payload lines indent two spaces under the flush header (design-system
  // tool rows: header at column 0, everything below carries two spaces).
  // Code previews indent at creation; plain result lines indent here.
  // Code tools (codemode, python) are the exception: native-tool parity.
  // The header above is untouched (dot + provider colors as-is); everything
  // below mirrors the bash tree — bold execution lines, muted └ output
  // anchor, plain dim meta footer with no └─ prefix.
  if (codeCount > 0) {
    const theme = activeTheme();
    // Program lines sit where a bash row's command lines sit: tool-name level,
    // regular weight. Output keeps the output tone even on failure; the `!`
    // header and the `failed` word already say it failed.
    const codeToken = status === "pending" ? "dim" : "toolTitle";
    const outputToken = "toolOutput";
    const boldCode = (line: string) => trFg(theme, codeToken, line);
    const treeOutput = visibleResult.map((line, index) =>
      index === 0
        ? `  ${trFg(theme, "dim", "└")} ${trFg(theme, outputToken, line)}`
        : `    ${trFg(theme, outputToken, line)}`,
    );
    const body = [
      truncateToWidth(renderedHeader, renderWidth),
      ...[...codeLines.map(boldCode), ...treeOutput].map((line) => truncateToWidth(line, renderWidth)),
    ];
    return footerMeta
      ? [...body, trFg(theme, "dim", truncateToWidth(`  ${footerMeta}`, renderWidth))]
      : body;
  }
  const payload = visiblePayload.map((rawLine) =>
    truncateToWidth(rawLine.length > 0 ? `  ${rawLine}` : rawLine, renderWidth),
  );
  const body = [truncateToWidth(renderedHeader, renderWidth), ...payload];
  return footerMeta
    ? [...body, trFg(activeTheme(), "dim", truncateToWidth(`  └─ ${footerMeta}`, renderWidth))]
    : body;
}

/** Bare header: provider + tool, never sniffed from output or args. */
export function bareExternalToolHeader(
  kind: ExternalToolFrameKind,
  toolName?: string,
): { provider: string; action?: string } {
  const provider = externalToolProvider(kind, toolName);
  const action = externalToolAction(kind, toolName);
  return {
    provider,
    action: action ?? (toolName && toolName !== provider ? toolName : undefined),
  };
}

/** Frame styling resolves through the active theme's tokens — never hardcoded
 *  color bytes — so the frame downgrades per terminal exactly like the native
 *  theme-backed rows and follows a theme switch. The theme is read lazily per
 *  render (`activeTheme`); a runtime without one renders plain text. */

/** Test/embedding hook: override the active prefs snapshot (drives frame
 *  styling and activeUltracompact() without running the extension factory). */
export function setActivePrefsSnapshotForTests(prefs: XtrmUiPrefs | null): void {
	activePrefsSnapshot = prefs;
}

// Ultra rows read the active theme through the same lazy provider as the
// thinking rows: tokens, never baked hex, so a theme change reaches them and
// 256-colour terminals get pi's downsampled escapes.
function ultraFg(token: string, text: string): string {
	const theme = activeTheme();
	return theme ? theme.fg(token, text) : text;
}

function ultraBold(token: string, text: string): string {
	const theme = activeTheme();
	return theme ? styledText(theme, token, text) : text;
}

export function ultraExternalSubject(toolName: string | undefined, args: Record<string, unknown>): string | undefined {
  const code = typeof args.code === "string" ? codeBody(args.code) : "";
  const firstCode = code.split("\n")[0]?.trim();
  if (firstCode) return shortenCommand(firstCode);
  switch (toolName) {
    case "BashBackground":
      return typeof args.command === "string" && args.command ? shortenCommand(stripSetupPrefix(args.command)) : undefined;
    case "Monitor": {
      if (typeof args.command === "string" && args.command) return shortenCommand(stripSetupPrefix(args.command));
      const ws = asRecord(args.ws);
      return typeof ws?.url === "string" && ws.url ? shortenCommand(ws.url) : undefined;
    }
    case "BackgroundStop":
      return typeof args.task_id === "string" && args.task_id ? args.task_id : undefined;
    case "SendMessage": {
      if (typeof args.to === "string" && args.to) return `to ${args.to}`;
      if (typeof args.reply_to === "string" && args.reply_to) return `reply ${args.reply_to}`;
      if (typeof args.cancel === "string" && args.cancel) return `cancel ${args.cancel}`;
      if (typeof args.status === "string" && args.status) return `status ${args.status}`;
      return undefined;
    }
    default:
      break;
  }
  // Specialist lifecycle and Substrate calls name their subject from args:
  // the issue ref for a dispatch or a Substrate read, the activation id for
  // a follow-up on an already-started activation.
  if (toolName?.startsWith("specialist_")) {
    const ref = subjectText(args.issue_ref) ?? subjectText(args.bead_id);
    const activation = subjectText(args.activation_id);
    const specialist = subjectText(args.specialist);
    return [specialist, ref ?? activation].filter(Boolean).join("  ") || ref || activation || specialist;
  }
  if (toolName?.startsWith("substrate_")) {
    const ref = subjectText(args.ref) ?? subjectText(args.issue_ref);
    if (ref) return ref;
    const project = subjectText(args.project);
    const query = subjectText(args.query);
    return [project, query].filter(Boolean).join("  ") || subjectText(args.action);
  }
  return undefined;
}

function subjectText(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Offset just past a leading `[GitNexus]`-style framing line, or 0 when the
 *  text carries no such header. String scan: the input is arbitrary tool
 *  output, so a backtracking pattern here is a ReDoS surface (CORE-2694). */
function afterBracketHeader(text: string): number {
  if (!text.startsWith("[")) return 0;
  const close = text.indexOf("]");
  const newline = text.indexOf("\n");
  // No newline: the whole text is the bracket line, which is content here.
  if (close < 0 || newline < 0 || close > newline) return 0;
  // Framing only when nothing but [ \t\r] follows the closing bracket — the
  // class the replaced pattern used, not String#trim's wider definition.
  for (let i = close + 1; i < newline; i++) {
    const c = text.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0d) return 0;
  }
  return newline + 1;
}

/** `---`, `----`, `---   ` on a line of its own: the trailing hint marker a
 *  framed tool result appends (the hint itself can hold braces). */
function isHintSeparator(line: string): boolean {
  let i = 0;
  while (i < line.length && line.charCodeAt(i) === 0x2d) i++;
  // Exactly three dashes: `/---\s*\n/` could not match a fourth, because the
  // dash is not whitespace and `\s*` may not consume it.
  if (i !== 3) return false;
  for (; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 0x20 && c !== 0x09 && c !== 0x0d) return false;
  }
  return true;
}

/** Strip a tool's result framing: a leading `[bracket]` line and everything
 *  from the first `---` hint separator on. Linear string scans only. */
function stripToolFraming(text: string): string {
  const trimmed = text.trim();
  const body = trimmed.slice(afterBracketHeader(trimmed));
  const lines = body.split("\n");
  // A separator needs a line before and after it; a body opening with `---`
  // is content, exactly as the previous newline-anchored split treated it.
  for (let i = 1; i < lines.length - 1; i++) {
    if (isHintSeparator(lines[i]!)) return lines.slice(0, i).join("\n").trim();
  }
  return body.trim();
}

export function ultraExternalPrimary(toolName: string | undefined, resultTexts: string[]): string | undefined {
  if (resultTexts.length === 0) return undefined;
  const joined = resultTexts.join("\n");
  if (toolName === "ListAgents") {
    const roster = joined.match(/Peer sessions \((\d+)\)/);
    if (roster) return `${roster[1]} ${roster[1] === "1" ? "peer" : "peers"}`;
  }
  // JSON results pretty-print with a bare `{` first line: summarize the
  // shape instead (`{a, b, +1}`, `[N items]`).
  // A tool may frame its JSON: GitNexus puts a `[GitNexus]` line before it and
  // a `---` hint after it.
  const body = stripToolFraming(joined);
  // Specialist and Substrate payloads carry no readable outcome on a folded
  // row; a `{status, issue_ref, +N}` key list says nothing. Their subjects
  // come from args, and specialist rows render their own line below.
  if ((toolName?.startsWith("specialist_") || toolName?.startsWith("substrate_")) &&
      (body.startsWith("{") || body.startsWith("["))) {
    return undefined;
  }
  if (body.startsWith("{") || body.startsWith("[")) {
    try {
      const summary = summarizeJsonValue(JSON.parse(body));
      if (summary) return summary;
    } catch {
      // Cut pretty-printed JSON: its first line would read as `"key": {`,
      // which says nothing; the row is clearer without a primary. A one-line
      // text that only opens with a brace keeps the first-line rule.
      if (body.includes("\n")) return undefined;
    }
  }
  const first = joined.split("\n")
    .map((line) => line.trim())
    // Skip bracket-only echoes (`[GitNexus]` with nothing after it would
    // duplicate the header provider).
    .find((line) => /[A-Za-z0-9]/.test(line) && !/^\s*\[[^\]]*\]\s*$/.test(line));
  return first ? shortenCommand(first, 80) : undefined;
}

function summarizeJsonValue(value: unknown): string | undefined {
  if (Array.isArray(value)) return `[${value.length} ${value.length === 1 ? "item" : "items"}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value);
    if (keys.length === 0) return "{}";
    const shown = keys.slice(0, 3).join(", ");
    return keys.length > 3 ? `{${shown}, +${keys.length - 3}}` : `{${shown}}`;
  }
  return undefined;
}

/** Single-line ultra frame row: bare provider/action header (never sniffed),
 *  no `●` except Class B, no `·` — the outcome rides the dim level. */
/** Specialist lifecycle verbs for the folded row; the tool name picks one. */
const SPECIALIST_VERBS: Record<string, string> = {
  specialist_dispatch: "Dispatched",
  specialist_resume: "Resumed",
  specialist_retry: "Retried",
  specialist_reply: "Replied",
  specialist_steer: "Steered",
  specialist_stop_activation: "Stopped",
  specialist_result: "Finished",
  specialist_status: "Checked",
  specialist_feed: "Read",
  specialist_list: "Listed",
  specialist_lease_reconcile: "Reconciled",
};

/** Specialist calls that report a settled activation when the result is done. */
const SPECIALIST_FINISHING = new Set([
  "specialist_dispatch",
  "specialist_resume",
  "specialist_retry",
  "specialist_result",
  "specialist_status",
]);

/** Activation durations read in minutes: `4m12s`, not `252s`. */
function specialistDuration(durationMs: number): string {
  if (durationMs < 60_000) return formatDuration(durationMs) ?? "";
  const total = Math.round(durationMs / 1000);
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

function parsedResultObject(resultTexts: string[]): Record<string, unknown> | undefined {
  if (resultTexts.length === 0) return undefined;
  const body = stripToolFraming(resultTexts.join("\n"));
  try {
    const value = JSON.parse(body);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/**
 * specialist_* rows: `● reviewer dispatched  CORE-2573`, `○ reviewer finished
 * CORE-2573  PASS  4m12s`, `! reviewer failed  CORE-2573  lease expired
 * 1m03s`. The identity leads and the verb follows it in lower case. The name,
 * ref and outcome come from the result payload, with args as the fallback; the
 * JSON key list never rides the row.
 */
function buildSpecialistUltraLine(
  toolName: string,
  args: Record<string, unknown>,
  resultTexts: string[],
  status: ToolRowStatus,
  durationMs?: number,
): string | undefined {
  const data = parsedResultObject(resultTexts) ?? {};
  const specialist = subjectText(data["specialist"]) ?? subjectText(args.specialist);
  const ref = subjectText(data["issue_ref"]) ?? subjectText(data["bead_id"])
    ?? subjectText(args.issue_ref) ?? subjectText(args.bead_id);
  const activation = subjectText(data["activation_id"]) ?? subjectText(args.activation_id);
  const subject = ref ?? activation ?? subjectText(args.worktree);
  if (!specialist && !subject) return undefined;
  const state = subjectText(data["state"]);
  const failure = status === "error" || state === "failed" || subjectText(data["status"]) === "failed";
  const running = !failure && (status === "pending" || state === "running" || state === "pending" || state === "queued");
  const base = SPECIALIST_VERBS[toolName] ?? "Checked";
  const words = failure ? "Failed" : running ? base : SPECIALIST_FINISHING.has(toolName) ? "Finished" : base;
  const verb = words.charAt(0).toLowerCase() + words.slice(1);
  const marker = failure ? ultraFg("error", "!") : ultraFg("dim", running ? "●" : "○");
  const extra = failure
    ? subjectText(data["reason"]) ?? subjectText(data["detail"])
    : subjectText(data["result_status"]);
  const identity = specialist ?? "specialist";
  let row = `${marker} ${ultraFg("toolTitle", identity)} ${ultraBold("toolTitle", verb)}`;
  if (subject) row += `  ${ultraFg("toolTitle", subject)}`;
  if (extra) row += `  ${ultraFg("dim", extra)}`;
  if (durationMs != null && durationMs >= 1000) row += `  ${ultraFg("dim", specialistDuration(durationMs))}`;
  return row;
}

export function buildUltraExternalLine(
  toolName: string | undefined,
  args: Record<string, unknown>,
  resultTexts: string[],
  status: ToolRowStatus,
  durationMs?: number,
): string {
  if (toolName?.startsWith("specialist_")) {
    try {
      const specialistRow = buildSpecialistUltraLine(toolName, args, resultTexts, status, durationMs);
      if (specialistRow) return specialistRow;
    } catch {
      // Fall through to the generic row: a specialist row must never break a render.
    }
  }
  const kind = externalToolFrameKind(toolName) ?? "external";
  const bare = bareExternalToolHeader(kind, toolName);
  const subject = ultraExternalSubject(toolName, args);
  const hidden = externalHiddenLines(toolName, args);
  const primary = resultTexts.length > 0 ? ultraExternalPrimary(toolName, resultTexts) : undefined;
  const isError = status === "error";
  // No dots on tool rows, ever: the dot marks assistant messages only.
  const dot = isError ? `${ultraFg("error", "!")} ` : "  ";
  // The action word stays plain and the tool name alone is bold — `used
  // SendMessage`, never a wholly bold head. No provider hue.
  const verb = (text: string) => ultraFg("toolTitle", text);
  const span = (text: string) => ultraBold("toolTitle", text);
  const sub = (text: string) => ultraFg("toolTitle", text);
  const actionPart = bare.action && bare.action !== bare.provider ? bare.action : undefined;
  // A program reads as what it is, in the shell row's words ("Ran code"), and
  // matches the folded group's summary.
  const runsCode = typeof args.code === "string" && args.code.trim().length > 0;
  const name = runsCode
    ? ULTRA_CODE_NOUN
    : [bare.provider, ...(actionPart ? [actionPart] : [])].join(" ");
  let row = `${dot}${verb(runsCode ? ULTRA_CODE_VERB : "used")} ${span(name)}`;
  if (subject) row += ` ${sub(subject)}`;
  // The code the row does not show, counted in the same words as a bash row so
  // `+N lines` means one thing everywhere. Metadata tier, one slot only.
  if (hidden > 0) {
    row += `  ${ultraFg("dim", `+${hidden} ${hidden === 1 ? "line" : "lines"}`)}`;
  }
  if (primary) row += `  ${ultraFg(isError ? "muted" : "dim", primary)}`;
  if (isError && !/fail(ed|ure)?/i.test(primary ?? "")) {
    row += `  ${ultraFg("error", "failed")}`;
  }
  return row;
}

export function renderExternalToolLines(
  lines: string[],
  width: number,
  kind: ExternalToolFrameKind,
  expanded = false,
  toolName?: string,
  durationMs?: number,
  status: ToolRowStatus = "pending",
  bareHeader = false,
  resultCap: number = DEFAULT_PREFS.resultPreviewLines,
  callSummary?: string,
  codeCount = 0,
): string[] {
  // Blank filtering is per-section so the code/result boundary survives it:
  // codeCount indexes pre-filter lines, and the frame needs the post-filter
  // code length to keep the result budget off the program lines.
  const rtrimmed = lines.map((line) => line.trimEnd());
  const codeSection = codeCount > 0 ? rtrimmed.slice(0, codeCount) : [];
  const resultSection = codeCount > 0 ? rtrimmed.slice(codeCount) : rtrimmed;
  const keptCode = codeSection.filter((line) => !isBlankRenderedLine(line));
  const contentLines = [...keptCode, ...resultSection.filter((line) => !isBlankRenderedLine(line))];
  return contentLines.length > 0
    ? renderExternalToolBackgroundLines(contentLines, width, kind, expanded, toolName, durationMs, status, bareHeader, resultCap, callSummary, keptCode.length)
    : [];
}

async function installExternalToolFramePatch(): Promise<void> {
  const entryPath = resolvePiCodingAgentEntryPath();
  const mod = await import(pathToFileURL(entryPath).href) as {
    ToolExecutionComponent?: ToolExecutionComponentCtor;
    AssistantMessageComponent?: { prototype?: BoundaryProto };
    UserMessageComponent?: { prototype?: BoundaryProto };
    CompactionSummaryMessageComponent?: { prototype?: BoundaryProto };
    BranchSummaryMessageComponent?: { prototype?: BoundaryProto };
    CustomMessageComponent?: { prototype?: BoundaryProto };
  };
  const proto = mod.ToolExecutionComponent?.prototype as
    | (ToolExecutionComponentCtor["prototype"] & {
      [PATCHED_EXTERNAL_TOOL_FRAME]?: number;
      [ORIGINAL_EXTERNAL_RENDER]?: (width: number) => string[];
      [ORIGINAL_EXTERNAL_GET_RENDER_SHELL]?: () => "default" | "self";
    })
    | undefined;
  if (!proto) return;

  const render = selectPatchBase(
    proto.render,
    proto[PATCHED_EXTERNAL_TOOL_FRAME],
    EXTERNAL_TOOL_FRAME_PATCH_VERSION,
    proto[ORIGINAL_EXTERNAL_RENDER],
    "xtrm-ui external tool frame patch",
  );
  if (!render) return;
  proto[ORIGINAL_EXTERNAL_RENDER] ??= render;
  proto[ORIGINAL_EXTERNAL_GET_RENDER_SHELL] ??= proto.getRenderShell;
  const getRenderShell = proto[ORIGINAL_EXTERNAL_GET_RENDER_SHELL];

  // Click-to-expand for framed rows. The frame replaces pi's rendered lines,
  // so pi's own MouseRegion around the result no longer covers them; this is
  // the same toggle pi uses (setExpanded), driven from the prototype instead.
  // Reinstalled with every version bump, like render: reaching this line means
  // the installed closures are stale.
  const protoCtor = proto as ToolExecutionComponentCtor["prototype"] & {
    [ORIGINAL_EXTERNAL_HANDLE_MOUSE]?: (event: ToolMouseEvent) => unknown;
    [ORIGINAL_EXTERNAL_SET_EXPANDED]?: (expanded: boolean) => void;
  };
  protoCtor[ORIGINAL_EXTERNAL_HANDLE_MOUSE] ??= protoCtor.handleMouse;
  protoCtor[ORIGINAL_EXTERNAL_SET_EXPANDED] ??= protoCtor.setExpanded;
  const inheritedHandleMouse = protoCtor[ORIGINAL_EXTERNAL_HANDLE_MOUSE];
  const inheritedSetExpanded = protoCtor[ORIGINAL_EXTERNAL_SET_EXPANDED];
  // >0 while a click is being handled: setExpanded then comes from the pointer,
  // anywhere else from ctrl+o's expand/collapse-all (see noteSetExpanded).
  let pointerDepth = 0;
  const asPointer = (fn: () => void) => {
    pointerDepth++;
    try {
      fn();
    } finally {
      pointerDepth--;
    }
  };
  protoCtor.handleMouse = function patchedHandleMouse(this: PatchableToolExecutionComponent, event: ToolMouseEvent) {
    if (activeFoldTools()) {
      const routed = routeGroupedMouse(this as unknown as GroupedTool, event, asPointer);
      if (routed !== NOT_GROUPED) return routed;
    }
    let out: unknown;
    asPointer(() => {
      out = externalToolRowClick(this, event) === true ? { handled: true } : inheritedHandleMouse?.call(this, event);
    });
    return out;
  };
  protoCtor.setExpanded = function patchedSetExpanded(this: PatchableToolExecutionComponent, expanded: boolean) {
    if (activeFoldTools()) noteSetExpanded(this, expanded, pointerDepth > 0);
    return inheritedSetExpanded?.call(this, expanded);
  };

  installGroupBoundaries(mod.AssistantMessageComponent?.prototype, mod.UserMessageComponent?.prototype, [
    mod.CompactionSummaryMessageComponent?.prototype,
    mod.BranchSummaryMessageComponent?.prototype,
    mod.CustomMessageComponent?.prototype,
  ]);

  proto.getRenderShell = function patchedGetRenderShell(this: PatchableToolExecutionComponent) {
    const kind = externalToolFrameKind(this.toolName);
    if (kind) return "self";
    return getRenderShell?.call(this) ?? "default";
  };

  // Folding sits on top of the frame: it only decides what of the frame's own
  // render is visible, so a failure there falls back to the plain frame.
  proto.render = function patchedRender(this: PatchableToolExecutionComponent, width: number) {
    const theme = activeFoldTools() ? activeTheme() : undefined;
    if (theme) {
      try {
        const grouped = renderGroupedTool(this as unknown as GroupedTool, width, theme, (w) => frameRender.call(this, w), GROUP_VIEW);
        if (grouped) return grouped;
      } catch {
        // Never take the interactive mode down; draw the ungrouped row.
      }
    }
    return frameRender.call(this, width);
  };

  function frameRender(this: PatchableToolExecutionComponent, width: number): string[] {
    const kind = externalToolFrameKind(this.toolName);
    if (kind) this.__xtrmExternalStartedAt ??= Date.now();
    const rendered = render!.call(this, width);
    if (!kind || rendered.length === 0) return rendered;

    // pi hands streaming chunks over as a result with isPartial set: the call
    // is still running until a final result arrives.
    const settled = Boolean(this.result) && !this.isPartial;
    if (settled && this.__xtrmExternalDurationMs == null) {
      this.__xtrmExternalDurationMs = this.result?.durationMs ?? Date.now() - (this.__xtrmExternalStartedAt ?? Date.now());
    }
    const firstContentIndex = rendered.findIndex((line) => !isBlankRenderedLine(line));
    const leading = firstContentIndex > 0 ? rendered.slice(0, firstContentIndex) : [];
    const isExpanded = Boolean(this.expanded) || activeExtNoCompact();
    const codeCap = activeCommandPreviewLines();
    const content = externalToolContentLines(this, rendered, isExpanded, codeCap);
    const preview = externalToolCodePreview(this.toolName, getToolArgs(this));
    // Code tools always take the bare header path (first content line is
    // program text, never a sniffable output header); the first code line
    // still rides along as the header summary via callSummary.
    const bareHeader = true;
    const callSummary = preview?.[0]?.trim() || undefined;
    // Pre-filter code-section length: renderExternalToolLines filters blanks
    // per-section and re-derives the boundary, so this stays valid.
    const tailLength = preview && this.result ? (resultTextLinesOnly(this)?.length ?? 0) : 0;
    const codeCount = preview ? Math.max(0, content.length - tailLength) : 0;
    const status: ToolRowStatus = settled ? (this.result!.isError ? "error" : "success") : "pending";
    if (activeUltracompact() && !isExpanded) {
      try {
        const line = buildUltraExternalLine(
          this.toolName,
          getToolArgs(this),
          this.result ? collectResultTexts(this) : [],
          status,
          this.__xtrmExternalDurationMs,
        );
        return [...leading, truncateToWidth(line, Math.max(8, width))];
      } catch {
        return rendered;
      }
    }
    let styled: string[];
    try {
      styled = renderExternalToolLines(
        content,
        width,
        kind,
        isExpanded,
        this.toolName,
        this.__xtrmExternalDurationMs,
        status,
        bareHeader,
        activeExtPreviewLines(),
        callSummary,
        codeCount,
      );
    } catch {
      // A patched renderer must never take the interactive mode down.
      return rendered;
    }
    return styled.length > 0 ? [...leading, ...styled] : rendered;
  }

  proto[PATCHED_EXTERNAL_TOOL_FRAME] = EXTERNAL_TOOL_FRAME_PATCH_VERSION;
}

type BoundaryProto = {
  render?: (width: number) => string[];
  [GROUP_BOUNDARY_PATCH]?: number;
  [ORIGINAL_BOUNDARY_RENDER]?: (width: number) => string[];
};
type AssistantLike = { lastMessage?: Parameters<typeof classifyAssistant>[0]; isStreaming?: boolean };

/**
 * Group boundaries are seen through the message components' render: a user
 * message, or an assistant message with visible text, starts a new group. A
 * carrier step (thinking plus tool calls only) draws nothing while folding is
 * on, and neither does a step still streaming its thinking mid-group; the
 * summary line says `thinking` instead. At a turn's start the group is empty
 * and pi's thinking row stays as the sign of life.
 */
function installGroupBoundaries(
  assistant: BoundaryProto | undefined,
  user: BoundaryProto | undefined,
  summaries: Array<BoundaryProto | undefined> = [],
): void {
  // Compaction and branch summaries open a rebuilt transcript: the calls kept
  // after them start a group of their own. An extension message (a steer, a
  // wake, a card) delivered mid-batch sits between two calls: the calls after
  // it start a new group, so an opened group never runs on below the card.
  for (const summary of summaries) {
    wrapBoundaryRender(summary, (component: object) => {
      noteBoundary(component);
      return "show";
    });
  }
  wrapBoundaryRender(assistant, (component: AssistantLike) => {
    const role = classifyAssistant(component.lastMessage);
    if (role === "boundary") {
      noteBoundary(component);
      return "show";
    }
    if (role === "carrier" || (component.isStreaming === true && currentGroupHasMembers())) {
      noteCarrier(component);
      return "hide";
    }
    return "show";
  }, true);
  wrapBoundaryRender(user, (component: object) => {
    noteBoundary(component);
    return "show";
  });
}

/** Set on our wrapper function: the render it wraps. */
const BOUNDARY_INNER = "__xtrmUiBoundaryInner";
type BoundaryRender = ((width: number) => string[]) & { [BOUNDARY_INNER]?: (width: number) => string[] };

/** Every row's text starts here; columns 0-1 hold its marker (`●`, `!`, `▸`). */
const TEXT_COLUMN = 2;

/**
 * Puts agent prose on the rows' grid. pi pads prose by `outputPad` and our
 * transformer puts `● ` inside that padding, so the dot landed one column in
 * and the text two columns right of every tool row. The prose is rendered
 * `shift` columns narrower, every line moves to the text column (wrapped
 * lines hang under the text, after pi's wrap, so nothing reflows), and the
 * dot moves into the marker columns.
 */
export function alignAssistantLines(lines: string[], shift: number): string[] {
  if (shift <= 0) return lines;
  const pad = " ".repeat(shift);
  return lines.map((line) => {
    const dotted = line.match(/^( *)((?:\x1b\[[0-9;]*m)*)● /);
    if (dotted) return `${dotted[2]}● ${" ".repeat(Math.max(0, dotted[1]!.length + shift - TEXT_COLUMN))}${line.slice(dotted[0].length)}`;
    // Thinking rows carry their own indent column behind the zero-width anchor.
    if (/^ *(?:\x1b\[[0-9;]*m)*​/.test(line)) return line;
    return stripAnsi(line).length > 0 ? pad + line : line;
  });
}

/** A carrier's thinking as a group row: pi's collapsed row on the two marker columns. */
export function carrierThinkingRow(carrier: AssistantLike): string | undefined {
  const blocks = (carrier.lastMessage as { content?: unknown } | undefined)?.content;
  if (!Array.isArray(blocks)) return undefined;
  const text = (blocks as Array<{ type?: unknown; thinking?: unknown }>)
    .filter((block) => block?.type === "thinking" && typeof block.thinking === "string")
    .map((block) => block.thinking as string)
    .join("\n");
  if (!text.trim()) return undefined;
  const row = buildCollapsedThinkingRow(buildThinkingRecap(text), collapsedThinkingStyle(activeTheme));
  return row.replace(INDENT_ANCHOR, " ");
}

const GROUP_VIEW: GroupViewOptions = {
  thinkingRow: (carrier) => carrierThinkingRow(carrier as AssistantLike),
};

function wrapBoundaryRender<C extends object>(
  proto: BoundaryProto | undefined,
  view: (component: C) => "show" | "hide",
  alignProse = false,
): void {
  if (!proto || typeof proto.render !== "function") return;
  if (proto[GROUP_BOUNDARY_PATCH] === EXTERNAL_TOOL_FRAME_PATCH_VERSION) return;
  // Wrap the render installed now, minus our own older wrapper, so another
  // extension's patch installed after ours survives our upgrade. Wrappers
  // from before the marker existed are found through the saved original.
  const installed = proto.render as BoundaryRender;
  const render = installed[BOUNDARY_INNER] ?? proto[ORIGINAL_BOUNDARY_RENDER] ?? installed;
  proto[ORIGINAL_BOUNDARY_RENDER] = undefined;
  const wrapper: BoundaryRender = function patchedBoundaryRender(this: C, width: number) {
    if (activeFoldTools()) {
      try {
        if (view(this) === "hide") return [];
      } catch {
        // Grouping is cosmetic: on any surprise, draw the message as pi does.
      }
    }
    if (alignProse) {
      const outputPad = (this as { outputPad?: number }).outputPad;
      const shift = TEXT_COLUMN - (typeof outputPad === "number" ? outputPad : 1);
      if (shift > 0 && width > shift + 8) return alignAssistantLines(render.call(this, width - shift), shift);
    }
    return render.call(this, width);
  };
  wrapper[BOUNDARY_INNER] = render;
  proto.render = wrapper;
  proto[GROUP_BOUNDARY_PATCH] = EXTERNAL_TOOL_FRAME_PATCH_VERSION;
}

function applyThinkingChrome(ctx: ExtensionContext): void {
  (ctx.ui as { setHiddenThinkingLabel?: (label?: string) => void }).setHiddenThinkingLabel?.("");
}

// ============================================================================
// Working indicator + turn summary
// ============================================================================

const WORKING_TICK_MS = 1000;

/** Custom entry type for the persisted per-turn summary. Custom entries never
 *  enter LLM context; the entry renderer below draws the transcript line. */
export const XTRM_TURN_SUMMARY_ENTRY = "xtrm-turn-summary";

export interface XtrmTurnSummary {
	seconds: number;
	tokens: number;
}

type UsageSides = { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; totalTokens?: unknown };
type UsageLike = { usage?: UsageSides; message?: { usage?: UsageSides } };

function usageSidesTotal(usage: UsageSides): number {
	// Fresh tokens only: input + output + cacheWrite. cacheRead re-transmits
	// the whole context on every response (~98% of the raw sum), so counting
	// it makes every turn look session-sized. totalTokens is unusable here
	// because it already includes cacheRead.
	let total = 0;
	for (const key of ["input", "output", "cacheWrite"] as const) {
		const value = usage[key];
		if (typeof value === "number" && Number.isFinite(value) && value > 0) total += value;
	}
	return total;
}

/** Defensive usage total: usage lives on assistant message entries
 *  (entry.message.usage), not on top-level entry.usage — standalone usage
 *  entries are rare (cache warming). Sums both, ignoring everything else. */
export function sumUsageTokens(entries: Array<UsageLike>): number {
	let total = 0;
	for (const entry of entries) {
		if (entry?.usage) total += usageSidesTotal(entry.usage);
		const messageUsage = entry?.message?.usage;
		if (messageUsage) total += usageSidesTotal(messageUsage);
	}
	return Math.round(total);
}

export function formatTokenCount(tokens: number): string {
	return tokens.toLocaleString("en-US");
}

export function formatTurnSummary(summary: XtrmTurnSummary): string {
	return `worked for ${summary.seconds}s, used ${formatTokenCount(summary.tokens)} tokens`;
}

/** Prefixes the first prose line of an assistant message with the response
 *  dot. The dot marks agent responses only — never tool rows, thinking rows,
 *  user messages, or the settled summary. Skips block-syntax openers (a dot
 *  before a fence/heading/quote/list would break the block) and is
 *  idempotent across re-renders. Plain marker, no ANSI: escapes inside
 *  markdown risk pi's width math. */
/** Block constructs whose lines are indented by their own syntax. */
const PROSE_GUARD = /^(```|~~~|#{1,6}\s|>|\||\s{4}|[-*+]\s|\d+[.)]\s)/;

/**
 * Headings are colour-only in pi (`heading: (text) => theme.fg("mdHeading", text)`),
 * so in a hue-free palette they would vanish into body text. Weight restores
 * the hierarchy: bold the ATX heading text, outside fenced blocks.
 */
export function boldMarkdownHeadings(markdown: string): string {
	if (!/^#{1,6}\s/m.test(markdown)) return markdown;
	let inFence = false;
	return markdown
		.split("\n")
		.map((line) => {
			const plain = stripAnsi(line);
			if (/^\s*(```|~~~)/.test(plain)) {
				inFence = !inFence;
				return line;
			}
			if (inFence) return line;
			const match = line.match(/^(#{1,6}\s{1,100})([^\n]{0,10000})$/);
			if (!match || match[2].trim() === "" || match[2].includes("\x1b[1m")) return line;
			// Headings carry weight rather than brightness; the theme owns the
			// escape so a no-color terminal degrades to plain text.
			const theme = activeTheme();
			return theme ? `${match[1]}${styledText(theme, undefined, match[2])}` : line;
		})
		.join("\n");
}

/** The dot that opens assistant prose. */
export const PROSE_BULLET = "\u25cf ";

/**
 * Opens assistant prose with the dot.
 *
 * Nothing else: pi re-wraps paragraphs itself and strips a paragraph's leading
 * whitespace, so any indent we add here is reflowed away. Wrapping the paragraph
 * ourselves to keep a hanging indent is not an option either — a break landing
 * inside a `code span` or a [link](url) splits the construct and leaks its
 * markup into the text. So the dot sits on the first line and continuation lines
 * run flush left, exactly as pi renders them.
 *
 * A message that opens with a construct of its own — heading, list, quote,
 * table, fenced code — gets no dot, and neither does anything already dotted
 * (idempotent across re-renders) or one of our thinking rows. A model-written
 * list keeps the theme's own bullet, so prose and list stay distinguishable.
 */
export function prefixAssistantDot(markdown: string): string | undefined {
	const lines = markdown.split("\n");
	const visible = (line: string) => line.replace(/[\s\u200b-\u200d\ufeff]/g, "") !== "";
	const index = lines.findIndex(visible);
	if (index === -1) return undefined;
	const first = lines[index].replace(ANSI_PATTERN, "").replace(/^\u200b/, "").trimStart();
	// Any "Thinking" head is one of our rows, not prose: tolerating the bare
	// word (not just the exact label) means a label tweak can never turn a
	// thinking row into an agent message with a dot in front of it.
	if (first.startsWith(PROSE_BULLET) || /^Thinking\b/.test(first)) return undefined;
	if (PROSE_GUARD.test(first)) return undefined;
	lines[index] = `${PROSE_BULLET}${lines[index]}`;
	return lines.join("\n");
}

type WorkingIndicatorUi = { setWorkingIndicator: (options?: { frames?: string[]; intervalMs?: number }) => void };

/** Leaves the working row without a spinner. pi's Loader draws `frame + " "`
 *  before the message and prepends nothing when the frame renders empty, so an
 *  empty frame list drops the glyph and its separator cell in one step; it also
 *  skips its animation loop for a list that short, so nothing ticks on our
 *  behalf.
 *
 *  Applied once per session, with no theme argument: nothing is painted, so no
 *  colour, no frame width, and no refresh on `/theme`. The row's remaining
 *  indent is the message's own (see `startTurnClock`). */
export function applyWorkingIndicator(ui: WorkingIndicatorUi): void {
	ui.setWorkingIndicator({ frames: [] });
}

type TurnClock = {
	startedAt: number;
	endedAt: number | undefined;
	tokensAtStart: number;
	timer: ReturnType<typeof setInterval> | undefined;
	ui: { setWorkingMessage: (message?: string) => void } | undefined;
};
const turnClock: TurnClock = { startedAt: 0, endedAt: undefined, tokensAtStart: 0, timer: undefined, ui: undefined };

function stopTurnClock(): void {
	if (turnClock.timer !== undefined) clearInterval(turnClock.timer);
	turnClock.timer = undefined;
	turnClock.ui = undefined;
}

/** Starts the elapsed ticker on agent_start; the message updates live and is
 *  the whole of the working row. now/schedule are injectable for tests.
 *
 *  The message opens with one space. pi pads the row by one column (`Text`,
 *  `paddingX=1`) and the spinner used to spend the two cells that carried the
 *  text out to `TEXT_COLUMN`; the space keeps the row on the grid that prose,
 *  tool rows and the settled line share. */
export function startTurnClock(
	ui: { setWorkingMessage: (message?: string) => void },
	tokensAtStart: number,
	now: number = Date.now(),
	schedule: (fn: () => void, ms: number) => ReturnType<typeof setInterval> = setInterval,
): void {
	stopTurnClock();
	turnClock.startedAt = now;
	turnClock.endedAt = undefined;
	turnClock.tokensAtStart = tokensAtStart;
	turnClock.ui = ui;
	ui.setWorkingMessage(" elapsed 0s");
	turnClock.timer = schedule(() => {
		const elapsed = Math.max(0, Math.round((Date.now() - turnClock.startedAt) / 1000));
		turnClock.ui?.setWorkingMessage(` elapsed ${elapsed}s`);
	}, WORKING_TICK_MS);
}

/** Freezes the ticker at turn end but keeps the totals: the final assistant
 *  message entry may land after agent_end, so measuring happens at settle. */
export function freezeTurnClock(now: number = Date.now()): void {
	if (turnClock.timer !== undefined) clearInterval(turnClock.timer);
	turnClock.timer = undefined;
	turnClock.endedAt = now;
}

/** Returns the turn totals from the frozen clock (null when no clock runs,
 *  so double-settle can never append twice). */
export function stopTurnClockAndSummarize(tokensAtEnd: number): XtrmTurnSummary | null {
	if (turnClock.ui === undefined) return null;
	const end = turnClock.endedAt ?? Date.now();
	const seconds = Math.max(0, Math.round((end - turnClock.startedAt) / 1000));
	const summary = { seconds, tokens: Math.max(0, Math.round(tokensAtEnd - turnClock.tokensAtStart)) };
	stopTurnClock();
	return summary;
}

function sessionUsageTokens(ctx: ExtensionContext): number {
	return sumUsageTokens(ctx.sessionManager.getEntries() as Array<UsageLike>);
}

function registerTurnSummary(pi: ExtensionAPI): void {
	pi.registerEntryRenderer(XTRM_TURN_SUMMARY_ENTRY, (entry, _options, theme) => {
		const data = (entry as { data?: Partial<XtrmTurnSummary> }).data ?? {};
		return new Text("  " + styledText(theme, "dim", formatTurnSummary({
			seconds: Math.max(0, Math.round(Number(data.seconds) || 0)),
			tokens: Math.max(0, Math.round(Number(data.tokens) || 0)),
		}), { italic: true }), 0, 0);
	});
	pi.on("agent_start", (_event, ctx) => {
		setAgentRunning(true);
		startTurnClock(ctx.ui, sessionUsageTokens(ctx));
	});
	pi.on("agent_end", () => {
		setAgentRunning(false);
		settleLiveGroup();
		freezeTurnClock();
	});
	pi.on("agent_settled", (_event, ctx) => {
		const summary = stopTurnClockAndSummarize(sessionUsageTokens(ctx));
		if (summary) pi.appendEntry(XTRM_TURN_SUMMARY_ENTRY, summary);
	});
	pi.on("session_shutdown", () => {
		stopTurnClock();
	});
}

// ============================================================================
// Chrome Application
// ============================================================================

function fitVisible(text: string, width: number): string {
  const truncated = truncateToWidth(text, width);
  return truncated + " ".repeat(Math.max(0, width - visibleWidth(truncated)));
}

function resolveThemeForPrefs(prefs: XtrmUiPrefs): XtrmResolvedThemeName {
  if (prefs.toolRowBg) return prefs.themeName;
  return prefs.themeName === "xtrm-light" ? "xtrm-light-flattools" : "xtrm-dark-flattools";
}

function formatThinking(level: string): string {
  return level === "off" ? "standard" : level;
}

function applyXtrmChrome(
  ctx: ExtensionContext,
  prefs: XtrmUiPrefs,
  getThinkingLevel: () => string,
): void {
  if (prefs.forceTheme) {
    ctx.ui.setTheme(resolveThemeForPrefs(prefs));
  }

  ctx.ui.setToolsExpanded(false);
  ctx.ui.setEditorComponent((tui, theme, keybindings) => {
    const editor = new XtrmEditor(tui, theme, keybindings);
    editor.setPrefs(prefs);
    return editor;
  });

  if (!prefs.showHeader) {
    ctx.ui.setHeader(undefined);
    return;
  }

  ctx.ui.setHeader((_tui, theme) => ({
    invalidate() {},
    render(width: number): string[] {
      const boxWidth = width >= 54 ? 50 : Math.max(24, width);
      const model = ctx.model?.id ?? "no-model";
      const thinking = getThinkingLevel();
      const border = (text: string) => theme.fg("borderAccent", text);
      const top = border(`╭${"─".repeat(Math.max(0, boxWidth - 2))}╮`);
      const line1 =
        border("│") +
        fitVisible(
          ` ${theme.fg("dim", ">_")} ${styledText(theme, undefined, "XTRM")} ${theme.fg("dim", "(v1.0.0)")}`,
          boxWidth - 2,
        ) +
        border("│");
      const gap = border("│") + fitVisible("", boxWidth - 2) + border("│");
      const line2 =
        border("│") +
        fitVisible(
          ` ${theme.fg("dim", "model:".padEnd(11))}${model} ${thinking}${theme.fg("accent", "    /model")}${theme.fg("dim", " to change")}`,
          boxWidth - 2,
        ) +
        border("│");
      const line3 =
        border("│") +
        fitVisible(
          ` ${theme.fg("dim", "directory:".padEnd(11))}${basename(ctx.cwd)}`,
          boxWidth - 2,
        ) +
        border("│");
      const bottom = border(`╰${"─".repeat(Math.max(0, boxWidth - 2))}╯`);

      return [top, line1, gap, line2, line3, bottom];
    },
  }));
}


// ============================================================================
// Tool Render Helpers
// ============================================================================

function renderVerticalPreview(theme: any, lines: string[], maxLines: number): string {
  const subset = lines.slice(0, maxLines);
  let text = subset.map((line) => theme.fg("toolOutput", line)).join("\n");
  if (lines.length > maxLines) text += `\n${theme.fg("dim", `… +${lines.length - maxLines} more lines`)}`;
  return text;
}


function lineRange(offset?: number, limit?: number): string | undefined {
  if (offset == null && limit == null) return undefined;
  const start = offset ?? 1;
  if (limit == null) return `${start}`;
  return `${start}-${start + limit - 1}`;
}


function summarizeCount(text: string): number {
  return text.split("\n").filter((line) => line.trim().length > 0).length;
}

function previewSummary(shown: number, total: number, noun: string, expanded: boolean): string | undefined {
  // Compact meta only: a hidden-content indicator, never the per-row
  // `showing x/y (ctrl+o expand)` bookkeeping. Ctrl+O keeps its global meaning.
  if (expanded) return undefined;
  const hidden = total - shown;
  if (hidden <= 0) return undefined;
  return `+${hidden} ${noun}${hidden === 1 ? "" : "s"}`;
}

// ============================================================================
// Editor (task p38n.3)
// ============================================================================

class XtrmEditor extends CustomEditor {
  constructor(...args: ConstructorParameters<typeof CustomEditor>) {
    super(...args);
  }

  setPrefs(prefs: XtrmUiPrefs): void {
    this.setPaddingX(prefs.density === "comfortable" ? 2 : 1);
  }

  render(width: number): string[] {
    return super.render(width);
  }
}

// ============================================================================
// Commands
// ============================================================================

function sendInfoMessage(pi: ExtensionAPI, title: string, content: string): void {
  pi.sendMessage({
    customType: "xtrm-ui-info",
    content,
    display: true,
    details: { title },
  });
}

function parseThemeArg(arg: string): XtrmThemeName | undefined {
  const normalized = arg.trim().toLowerCase();
  if (normalized === "dark") return "xtrm-dark";
  if (normalized === "light") return "xtrm-light";
  return undefined;
}

function parseDensityArg(arg: string): XtrmDensity | undefined {
  const normalized = arg.trim().toLowerCase();
  if (normalized === "compact") return "compact";
  if (normalized === "comfortable" || normalized === "normal") return "comfortable";
  return undefined;
}

function parseToggleArg(arg: string): boolean | undefined {
  const normalized = arg.trim().toLowerCase();
  if (normalized === "on") return true;
  if (normalized === "off") return false;
  return undefined;
}

function registerCommands(
  pi: ExtensionAPI,
  getPrefs: () => XtrmUiPrefs,
  setPrefs: (prefs: XtrmUiPrefs) => void,
  getThinkingLevel: () => string,
): void {
  pi.registerMessageRenderer("xtrm-ui-info", (message, _options, theme) => {
    const title = (message.details as { title?: string } | undefined)?.title ?? "XTRM UI";
    const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
    box.addChild(new Text(styledText(theme, "customMessageLabel", title), 0, 0));
    box.addChild(new Text(theme.fg("customMessageText", String(message.content ?? "")), 0, 0));
    return box;
  });

  pi.registerCommand("xtrm-ui", {
    description: "Show XTRM UI status and active preferences",
    handler: async (args, ctx) => {
      if (args.trim()) {
        ctx.ui.notify("Usage: /xtrm-ui", "warning");
        return;
      }

      const prefs = getPrefs();
      const contextUsage = ctx.getContextUsage();
      sendInfoMessage(pi, "XTRM UI status", [
        `Theme: ${prefs.themeName}`,
        `Density: ${prefs.density}`,
        `Show header: ${prefs.showHeader ? "yes" : "no"}`,
        `Force theme: ${prefs.forceTheme ? "on" : "off"}`,
        `Tool row background: ${prefs.toolRowBg ? "on" : "off"}`,
      `Command lines: ${prefs.commandPreviewLines}`,
      `Result lines: ${prefs.resultPreviewLines}`,
      `Diff lines: ${prefs.diffPreviewLines}`,
      `Extension lines: ${prefs.extPreviewLines}`,
      `Extension compaction: ${prefs.extNoCompact ? "off" : "on"}`,
      `Ultracompact: ${!prefs.ultracompact ? "off" : prefs.extNoCompact ? "on (idle: extension compaction is off)" : "on"}`,
      `Tool folding: ${!prefs.foldTools ? "off" : prefs.ultracompact ? "on" : "on (idle: ultracompact is off)"}`,
        `Model: ${ctx.model?.id ?? "none"}`,
        `Context: ${contextUsage?.tokens ?? "unknown"}/${contextUsage?.contextWindow ?? "unknown"}`,
      ].join("\n"));
    },
  });

  pi.registerCommand("xtrm-ui-theme", {
    description: "Switch XTRM UI theme: dark|light",
    getArgumentCompletions: (prefix) => {
      const values = ["dark", "light"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const themeName = parseThemeArg(args);
      if (!themeName) {
        ctx.ui.notify("Usage: /xtrm-ui-theme dark|light", "warning");
        return;
      }
      const prefs = { ...getPrefs(), themeName };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`XTRM UI theme set to ${themeName}`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-density", {
    description: "Switch editor density: compact|comfortable",
    getArgumentCompletions: (prefix) => {
      const values = ["compact", "comfortable"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const density = parseDensityArg(args);
      if (!density) {
        ctx.ui.notify("Usage: /xtrm-ui-density compact|comfortable", "warning");
        return;
      }
      const prefs = { ...getPrefs(), density };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`XTRM UI density set to ${density}`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-header", {
    description: "Toggle XTRM UI header: on|off",
    getArgumentCompletions: (prefix) => {
      const values = ["on", "off"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const showHeader = parseToggleArg(args);
      if (showHeader === undefined) {
        ctx.ui.notify("Usage: /xtrm-ui-header on|off", "warning");
        return;
      }
      const prefs = { ...getPrefs(), showHeader };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`XTRM UI header ${showHeader ? "enabled" : "disabled"}`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-forcetheme", {
    description: "Control whether xtrm-ui overrides the active theme: on|off",
    getArgumentCompletions: (prefix) => {
      const values = ["on", "off"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const forceTheme = parseToggleArg(args);
      if (forceTheme === undefined) {
        ctx.ui.notify("Usage: /xtrm-ui-forcetheme on|off", "warning");
        return;
      }
      const prefs = { ...getPrefs(), forceTheme };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`XTRM UI force theme ${forceTheme ? "enabled" : "disabled"}`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-rowbg", {
    description: "Toggle subtle tool-row background: on|off",
    getArgumentCompletions: (prefix) => {
      const values = ["on", "off"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const toolRowBg = parseToggleArg(args);
      if (toolRowBg === undefined) {
        ctx.ui.notify("Usage: /xtrm-ui-rowbg on|off", "warning");
        return;
      }
      const prefs = { ...getPrefs(), toolRowBg };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Tool row background ${toolRowBg ? "enabled" : "disabled"}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-command-lines", {
    description: "Collapsed command/code lines before the hidden-count: 1-20",
    handler: async (args, ctx) => {
      const n = Math.floor(Number(args.trim()));
      if (!Number.isFinite(n) || n < 1 || n > 20) {
        ctx.ui.notify("Usage: /xtrm-ui-command-lines <1-20>", "warning");
        return;
      }
      const prefs = { ...getPrefs(), commandPreviewLines: n };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Collapsed command lines set to ${n}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-result-lines", {
    description: "Collapsed result lines before the hidden-count: 1-50",
    handler: async (args, ctx) => {
      const n = Math.floor(Number(args.trim()));
      if (!Number.isFinite(n) || n < 1 || n > 50) {
        ctx.ui.notify("Usage: /xtrm-ui-result-lines <1-50>", "warning");
        return;
      }
      const prefs = { ...getPrefs(), resultPreviewLines: n };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Collapsed result lines set to ${n}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-ext-lines", {
    description: "Compacted visible lines for extension tool frames: 1-50",
    handler: async (args, ctx) => {
      const n = Math.floor(Number(args.trim()));
      if (!Number.isFinite(n) || n < 1 || n > 50) {
        ctx.ui.notify("Usage: /xtrm-ui-ext-lines <1-50>", "warning");
        return;
      }
      const prefs = { ...getPrefs(), extPreviewLines: n };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Extension compacted lines set to ${n}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-ext-compact", {
    description: "Compact extension tool output: on|off (off never compacts)",
    getArgumentCompletions: (prefix) => {
      const values = ["on", "off"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const on = parseToggleArg(args);
      if (on === undefined) {
        ctx.ui.notify("Usage: /xtrm-ui-ext-compact on|off", "warning");
        return;
      }
      const prefs = { ...getPrefs(), extNoCompact: !on };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Extension compaction ${on ? "enabled" : "disabled"}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-ultra", {
    description: "Ultracompact tool rows (header-only Class A, one-line Class B): on|off",
    getArgumentCompletions: (prefix) => {
      const values = ["on", "off"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const on = parseToggleArg(args);
      if (on === undefined) {
        ctx.ui.notify("Usage: /xtrm-ui-ultra on|off", "warning");
        return;
      }
      const prefs = { ...getPrefs(), ultracompact: on };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Ultracompact rows ${on ? "enabled" : "disabled"}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-fold", {
    description: "Fold each reply's tool calls into one summary line (ultracompact only): on|off",
    getArgumentCompletions: (prefix) => {
      const values = ["on", "off"].filter((item) => item.startsWith(prefix));
      return values.length > 0 ? values.map((value) => ({ value, label: value })) : null;
    },
    handler: async (args, ctx) => {
      const on = parseToggleArg(args);
      if (on === undefined) {
        ctx.ui.notify("Usage: /xtrm-ui-fold on|off", "warning");
        return;
      }
      const prefs = { ...getPrefs(), foldTools: on };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Tool folding ${on ? "enabled" : "disabled"}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-diff-lines", {
    description: "Diff preview lines for edit/write rows: 1-50",
    handler: async (args, ctx) => {
      const n = Math.floor(Number(args.trim()));
      if (!Number.isFinite(n) || n < 1 || n > 50) {
        ctx.ui.notify("Usage: /xtrm-ui-diff-lines <1-50>", "warning");
        return;
      }
      const prefs = { ...getPrefs(), diffPreviewLines: n };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify(`Diff preview lines set to ${n}.`, "info");
    },
  });

  pi.registerCommand("xtrm-ui-reset", {
    description: "Restore XTRM UI defaults",
    handler: async (_args, ctx) => {
      const prefs = { ...DEFAULT_PREFS };
      setPrefs(prefs);
      persistPrefs(pi, prefs);
      applyXtrmChrome(ctx, prefs, getThinkingLevel);
      ctx.ui.notify("XTRM UI reset to defaults", "info");
    },
  });
}

// ============================================================================
// XTRM Tool Renderers
// ============================================================================

type BuiltInTools = ReturnType<typeof createBuiltInTools>;

type XtrmWritePreview =
  | { kind: "created"; lineCount: number }
  | { kind: "updated"; diff: string; additions: number; removals: number }
  | { kind: "unchanged" };

type XtrmToolRenderState = {
  startedAt?: number;
  writePreview?: XtrmWritePreview;
  /** A result (partial or final) has rendered: the pending call row steps aside. */
  resultShown?: boolean;
};

type XtrmToolRenderContext = {
  executionStarted: boolean;
  isPartial: boolean;
  /** pi's own measurement; undefined while partial. */
  durationMs?: number;
  state: XtrmToolRenderState;
};

const toolCache = new Map<string, BuiltInTools>();

function createBuiltInTools(cwd: string) {
  return {
    bash: createBashTool(cwd),
    read: createReadTool(cwd),
    edit: createEditTool(cwd),
    write: createWriteTool(cwd),
    find: createFindTool(cwd),
    grep: createGrepTool(cwd),
    ls: createLsTool(cwd),
  };
}

function getTools(cwd: string): BuiltInTools {
  let tools = toolCache.get(cwd);
  if (!tools) {
    tools = createBuiltInTools(cwd);
    toolCache.set(cwd, tools);
  }
  return tools;
}

function getTextContent(result: { content: Array<{ type: string; text?: string }> }): string {
  const item = result.content.find((content) => content.type === "text");
  return item?.text ?? "";
}

function createWritePreview(path: string, nextContent: string): XtrmWritePreview {
  if (!path || !existsSync(path)) {
    return { kind: "created", lineCount: lineCount(nextContent) };
  }

  let currentContent = "";
  try {
    currentContent = readFileSync(path, "utf8");
  } catch {
    return { kind: "created", lineCount: lineCount(nextContent) };
  }

  if (currentContent === nextContent) return { kind: "unchanged" };

  const diff = createUnifiedLineDiff(currentContent, nextContent);
  const stats = diffStats(diff);
  return {
    kind: "updated",
    diff,
    additions: stats.additions,
    removals: stats.removals,
  };
}

/** Tool-row glyph: a failure trades the dot for a marker, so the state reads
 *  without colour. */
function toolGlyph(statusColor: string): string {
  return statusColor === "error" ? "!" : "●";
}

function appendToolTree(
  theme: any,
  lines: string[],
  outputLines: string[],
  meta?: string,
): string {
  const indented = lines.map((line, index) => (index === 0 || line.length === 0 ? line : `  ${line}`));
  outputLines.forEach((line, index) => {
    indented.push(index === 0
      ? `  ${theme.fg("dim", "└")} ${theme.fg("toolOutput", line)}`
      : `    ${theme.fg("toolOutput", line)}`);
  });
  if (meta) indented.push(`  ${theme.fg("dim", meta)}`);
  return indented.join("\n");
}

/** Live prefs snapshot for module-level render paths (the prototype patch has
 * no factory closure). Display only — the model always sees full args. */
let activePrefsSnapshot: XtrmUiPrefs | null = null;
export function activeResultPreviewLines(): number {
  return activePrefsSnapshot?.resultPreviewLines ?? DEFAULT_PREFS.resultPreviewLines;
}

/** Display-only cap for the executed-program section of code tools
 * (`/xtrm-ui-command-lines`). Mirrors the native bash command cap. */
export function activeCommandPreviewLines(): number {
  return activePrefsSnapshot?.commandPreviewLines ?? DEFAULT_PREFS.commandPreviewLines;
}

/** Compacted visible-line cap for extension frames (`/xtrm-ui-ext-lines`). */
export function activeExtPreviewLines(): number {
  return activePrefsSnapshot?.extPreviewLines ?? DEFAULT_PREFS.extPreviewLines;
}

/** Never compact extension output (`/xtrm-ui-ext-compact off`). */
export function activeExtNoCompact(): boolean {
  return activePrefsSnapshot?.extNoCompact ?? DEFAULT_PREFS.extNoCompact;
}

/** Ultracompact rows (`/xtrm-ui-ultra on`): header-only Class A, one-line Class B. Collapsed only. */
export function activeUltracompact(): boolean {
  return activePrefsSnapshot?.ultracompact ?? DEFAULT_PREFS.ultracompact;
}

/** Folded tool groups (`/xtrm-ui-fold on`): only while ultracompact rows are on. */
export function activeFoldTools(): boolean {
  return activeUltracompact() && (activePrefsSnapshot?.foldTools ?? DEFAULT_PREFS.foldTools);
}

/** Display-only segmentation: a `&&`/`||` chain is one string, so split it
 * into visual segments before capping — otherwise chained writes never
 * compact. The model still receives the raw command; a `&&` inside quotes
 * may mis-split on screen and nowhere else. */
export function splitCommandSegments(command: string): string[] {
  const parts = command.split(/ (&&|\|\|) /);
  const segments: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const op = parts[i + 1];
    segments.push(op ? `${parts[i]} ${op}` : (parts[i] ?? ""));
  }
  return segments.filter((s) => s.length > 0);
}

export function renderBashTree(
  theme: any,
  statusColor: string,
  command: string,
  outputLines: string[] = [],
  meta?: string,
  commandCap: number = DEFAULT_COMMAND_PREVIEW_LINES,
  expanded = false,
): string {
  const isError = statusColor === "error";
  // Ordinary activity stays neutral: the header reads at the tool-name level
  // (toolTitle), semibold for the identifier and upright for the subject, so a
  // tool row stays above the thinking tone. A failure is told by the `!`
  // marker in the brightest token; the header stays on the ladder.
  const nameToken = "toolTitle";
  const subjectToken = "toolTitle";
  const allCommands = splitCommandSegments(command).flatMap((seg) => seg.split("\n"));
  const cap = expanded ? allCommands.length : Math.min(Math.max(1, commandCap), allCommands.length);
  const [firstCommand = "", ...continuedCommands] = allCommands.slice(0, cap);
  const hiddenCommands = allCommands.length - cap;
  const countLine = hiddenCommands > 0
    ? `  ${theme.fg("dim", `+${hiddenCommands} ${hiddenCommands === 1 ? "line" : "lines"}`)}`
    : undefined;
  return appendToolTree(theme, [
    `${theme.fg(isError ? "error" : "dim", toolGlyph(statusColor))} ${styledText(theme, nameToken, "Ran")} ${theme.fg(subjectToken, firstCommand)}`,
    ...continuedCommands.map((line) => theme.fg(subjectToken, line)),
    ...(countLine ? [countLine] : []),
  ], outputLines, meta);
}

function renderNamedToolTree(
  theme: any,
  statusColor: string,
  label: string,
  subject: string,
  outputLines: string[] = [],
  meta?: string,
): string {
  const isError = statusColor === "error";
  return appendToolTree(theme, [
    `${theme.fg(isError ? "error" : "dim", toolGlyph(statusColor))} ${styledText(theme, "toolTitle", label)}${subject ? ` ${theme.fg("toolTitle", subject)}` : ""}`,
  ], outputLines, meta);
}

// ============================================================================
// Ultracompact rows (/xtrm-ui-ultra on). Collapsed only; expanded keeps the
// current rendering verbatim. No `●` on Class A (two-space indent matches the
// `● ` width), no `·` anywhere — fields split by dimming levels over
// two-space gaps. Thinking rows are untouched.
// ============================================================================

export interface UltraRowParts {
  statusColor: string;
  verb: string;
  /** Bold half of a two-part head (`Ran **shell command**`); absent keeps `verb` bold. */
  noun?: string;
  subject?: string;
  /** Primary meta: dim level. */
  primary?: string;
  /** Secondary meta: muted level. */
  secondary?: string;
}

export function renderUltraRow(theme: any, parts: UltraRowParts): string {
  const isError = parts.statusColor === "error";
  // One grayscale ladder for native and extension rows: the header (verb and
  // subject) is one block two steps below prose, where weight separates the
  // identifier from its subject; the result and duration sit at the marker tone.
  // Thinking rows stay a further step down, so a tool row never reads as a
  // thinking row. A failure keeps the header on that ladder: only the `!`
  // marker and the `failed` word take the brightest token, so a failed row
  // never outshines the prose. Nothing in a tool row is ever coloured.
  // A two-part head keeps the action word plain and bolds the subject noun, so
  // a row never reads as one bold block: `used **SendMessage**`, `Ran **code**`.
  const verb = parts.noun
    ? `${theme.fg("toolTitle", parts.verb)} ${styledText(theme, "toolTitle", parts.noun)}`
    : styledText(theme, "toolTitle", parts.verb);
  const subject = parts.subject ? ` ${theme.fg("toolTitle", parts.subject)}` : "";
  // Neutral rows keep two columns so text aligns with pi's `● ` marker width;
  // a failure replaces that prefix with `! ` at the same columns.
  let row = isError ? `${theme.fg("error", "!")} ${verb}` : `  ${verb}`;
  row += subject;
  // A failure's reason stays readable: only a success's result steps back.
  if (parts.primary) row += `  ${theme.fg(isError ? "muted" : "dim", parts.primary)}`;
  if (parts.secondary) row += `  ${theme.fg("dim", parts.secondary)}`;
  // Explicit failure word: the marker alone is easy to miss in a long log.
  if (isError && !/fail(ed|ure)?/i.test(`${parts.primary ?? ""} ${parts.secondary ?? ""}`)) {
    row += `  ${theme.fg("error", "failed")}`;
  }
  return row;
}

/** First command segment without a dangling `&&`/`||` tail. */
const SHELL_SEP = String.raw`\s*(?:&&|\|\||;|\n)\s*`;
const SHELL_WORD = String.raw`(?:"[^"]*"|'[^']*'|\$\([^)]*\)|[^\s;&|]+)`;

/** Setup a shell call runs before its real command. Only ever trimmed for display. */
const SETUP_PREFIXES = [
  new RegExp(String.raw`^\s*cd(?:\s+${SHELL_WORD})?${SHELL_SEP}`),
  new RegExp(String.raw`^\s*export\s+[A-Za-z_]\w*(?:=${SHELL_WORD}?)?(?:\s+[A-Za-z_]\w*(?:=${SHELL_WORD}?)?){0,20}${SHELL_SEP}`),
  new RegExp(String.raw`^\s*[A-Za-z_]\w*=${SHELL_WORD}?(?:${SHELL_SEP}|\s+)`),
  new RegExp(String.raw`^\s*set\s+[-+]\w+(?:\s+[-+]?\w+){0,20}${SHELL_SEP}`),
  new RegExp(String.raw`^\s*(?:source|\.)\s+${SHELL_WORD}(?:\s+${SHELL_WORD}){0,20}?${SHELL_SEP}`),
  /^\s*nice(?:\s+-n\s*-?\d+|\s+-\S+){0,20}\s+/,
  /^\s*ionice(?:\s+-[cnp]\s*\d+|\s+-\S+){0,20}\s+/,
  /^\s*timeout(?:\s+-[ks]\s+\S+|\s+-\S+){0,20}\s+\d[\d.]*[smhd]?\s+/,
];

/**
 * Drops the setup in front of a shell call. Most calls open with `cd`, env
 * assignments or wrappers such as `nice`, and that prefix then eats the whole
 * one-line budget on every row, so the row never says what ran. A command that
 * is nothing but setup keeps its text.
 */
export function stripSetupPrefix(command: string): string {
  let rest = command;
  for (;;) {
    const before = rest;
    for (const prefix of SETUP_PREFIXES) rest = rest.replace(prefix, "");
    if (rest === before) break;
  }
  return rest.trim() ? rest : command;
}

/**
 * The one-line subject is the command's first physical line, clipped to the
 * one-line budget. Showing the whole line (rather than only its first `&&`
 * segment) keeps the informative part visible; `+N lines` reports the rest.
 */
/**
 * Lines a one-line row does not show, in the one vocabulary every row uses:
 * non-blank physical lines of the payload behind the subject, minus the line
 * the subject already displays. Blank lines are not content, so a script with
 * airy spacing does not claim more hidden lines than it has.
 */
export function hiddenLineCount(text: string): number {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  return Math.max(0, lines.length - 1);
}

/** The hidden-line count for a framed tool: the same rule as bash, applied to
 *  whichever argument produced the row's subject (`code` for codemode/python,
 *  `command` for background tasks). */
/** A code arg without its leading run directive (`// @options {...}`) and
 * blank lines: the first remaining line is what the program actually does. */
export function codeBody(code: string): string {
  const lines = code.split("\n");
  let start = 0;
  while (start < lines.length && (lines[start]!.trim() === "" || /^\s*(\/\/|#)\s*@options\b/.test(lines[start]!))) start++;
  return lines.slice(start).join("\n");
}

export function externalHiddenLines(toolName: string | undefined, args: Record<string, unknown>): number {
  if (typeof args.code === "string" && args.code.trim().length > 0) return hiddenLineCount(codeBody(args.code));
  if (typeof args.command === "string" && args.command.trim().length > 0) return hiddenLineCount(stripSetupPrefix(args.command));
  return 0;
}

export function ultraBashSubject(command: string): string {
  const first = stripSetupPrefix(command).split("\n")[0] ?? "";
  return shortenCommand(first.replace(/\s{0,100}(&&|\|\|)\s{0,100}$/, ""));
}

/** Ultra verb for shell calls: the full phrase, not bare `Ran`. */
export const ULTRA_BASH_VERB = "Ran shell command";
/** The bold half of the shell head: `Ran **shell command**`. */
export const ULTRA_BASH_NOUN = "shell command";
/** Ultra verb for code tools (codemode, python): any call carrying a `code` arg. */
export const ULTRA_CODE_VERB = "Ran";
/** The bold half of the code row's head: `Ran **code**`. */
export const ULTRA_CODE_NOUN = "code";

function renderUltraPendingCall(theme: any, toolName: string, args: Record<string, unknown>): Text {
  const verb = toolName === "bash" ? "Ran" : toolName;
  const subject = toolName === "bash"
    ? ultraBashSubject(String(args.command ?? ""))
    : summarizeToolSubject(toolName, args);
  return new Text(renderUltraRow(theme, { statusColor: "accent", verb, subject }), 0, 0);
}

function renderPendingCall(toolName: string, args: Record<string, unknown>, theme: any, commandCap: number = DEFAULT_COMMAND_PREVIEW_LINES, expanded = false): Text {
  if (toolName === "bash") {
    return new Text(renderBashTree(theme, "accent", String(args.command ?? ""), [], undefined, commandCap, expanded), 0, 0);
  }
  return new Text(renderNamedToolTree(theme, "accent", toolName, summarizeToolSubject(toolName, args) ?? ""), 0, 0);
}

function summarizeToolSubject(toolName: string, args: Record<string, unknown>): string | undefined {
  switch (toolName) {
    case "bash": return shortenCommand(String(args.command ?? ""), 52);
    case "read": {
      const path = shortenPath(String(args.path ?? ""), 42);
      const range = lineRange(args.offset as number | undefined, args.limit as number | undefined);
      return range ? `${path}:${range}` : path;
    }
    case "edit":
    case "write": return shortenPath(String(args.path ?? ""), 42);
    case "find":
    case "grep": return String(args.pattern ?? "");
    case "ls": return shortenPath(String(args.path ?? "."), 42);
    default: return undefined;
  }
}

const SERENA_COMPACT_TOOLS = new Set([
  "find_symbol",
  "find_referencing_symbols",
  "insert_after_symbol",
  "replace_symbol_body",
  "read_file",
  "get_symbols_overview",
  "insert_before_symbol",
  "rename_symbol",
  "restart_language_server",
  "jet_brains_get_symbols_overview",
  "jet_brains_find_symbol",
  "jet_brains_find_referencing_symbols",
  "jet_brains_type_hierarchy",
  "search_for_pattern",
  "list_dir",
  "find_file",
  "create_text_file",
  "replace_content",
  "delete_lines",
  "replace_lines",
  "insert_at_line",
  "execute_shell_command",
  "get_current_config",
  "activate_project",
  "remove_project",
  "switch_modes",
  "open_dashboard",
  "check_onboarding_performed",
  "onboarding",
  "initial_instructions",
  "prepare_for_new_conversation",
  "summarize_changes",
  "think_about_collected_information",
  "think_about_task_adherence",
  "think_about_whether_you_are_done",
  "read_memory",
  "write_memory",
  "list_memories",
  "delete_memory",
  "rename_memory",
  "edit_memory",
  "serena_mcp_reset",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function summarizeSerenaSubject(toolName: string, input: Record<string, unknown>): string | undefined {
  switch (toolName) {
    case "find_symbol":
    case "find_referencing_symbols":
    case "replace_symbol_body":
    case "insert_after_symbol":
    case "insert_before_symbol":
    case "rename_symbol":
    case "jet_brains_find_symbol":
    case "jet_brains_find_referencing_symbols":
    case "jet_brains_type_hierarchy":
      return String(input.name_path_pattern ?? input.name_path ?? "symbol");
    case "get_symbols_overview":
    case "jet_brains_get_symbols_overview":
    case "read_file":
    case "create_text_file":
    case "replace_content":
    case "replace_lines":
    case "delete_lines":
    case "insert_at_line":
    case "list_dir":
    case "find_file":
      return shortenPath(String(input.relative_path ?? input.path ?? "."), 42);
    case "search_for_pattern":
      return shortenCommand(String(input.substring_pattern ?? ""), 52);
    case "read_memory":
    case "write_memory":
    case "delete_memory":
    case "rename_memory":
    case "edit_memory":
      return String(input.memory_name ?? input.old_name ?? "memory");
    case "activate_project":
    case "remove_project":
      return String(input.project ?? input.project_name ?? "project");
    case "switch_modes": {
      const modes = input.modes;
      if (Array.isArray(modes)) return modes.map((mode) => String(mode)).join(",");
      return "modes";
    }
    case "execute_shell_command":
      return shortenCommand(String(input.command ?? ""), 52);
    default:
      return undefined;
  }
}



function normalizeToolLabel(toolName: string): string {
  const gitnexusMap: Record<string, string> = {
    gitnexus_query: "gitnexus query",
    gitnexus_context: "gitnexus context",
    gitnexus_impact: "gitnexus impact",
    gitnexus_detect_changes: "gitnexus detect_changes",
    gitnexus_list_repos: "gitnexus list_repos",
    gitnexus_rename: "gitnexus rename",
    gitnexus_cypher: "gitnexus cypher",
  };

  if (gitnexusMap[toolName]) return gitnexusMap[toolName];

  if (toolName.startsWith("gitnexus_")) {
    return `gitnexus ${toolName.slice("gitnexus_".length)}`;
  }

  const idx = toolName.indexOf("_");
  if (idx > 0) {
    const head = toolName.slice(0, idx);
    const tail = toolName.slice(idx + 1);
    if (head && tail) return `${head} ${tail}`;
  }

  return toolName;
}



const XTRM_BUILTIN_TOOLS = new Set(["bash", "read", "edit", "write", "find", "grep", "ls"]);


function registerXtrmUiTools(pi: ExtensionAPI, getPrefs: () => XtrmUiPrefs): void {
  const tools = getTools(process.cwd());
  // One-line rows must stay one line at every width. `ToolRenderResultOptions`
  // carries no width, so the clip happens in the component's own render pass:
  // each line is cut to the terminal width (ending in "…") before Text wraps.
  const toolRowText = (theme: any, text: string) => {
    const bgFn = () => (getPrefs().toolRowBg ? (line: string) => theme.bg("selectedBg", line) : undefined);
    const component = new Text(text, 0, 0, bgFn()) as Text & { render?: (width: number) => string[] };
    const baseRender = typeof component.render === "function" ? component.render.bind(component) : undefined;
    component.render = (width: number) => {
      // Trees and expanded rows stay whole: their content must remain reachable,
      // so the terminal wraps them. Only a collapsed one-line row is clipped.
      if (!Number.isFinite(width) || width <= 0 || text.includes("\n")) {
        return baseRender ? baseRender(width) : text.split("\n");
      }
      const clipped = truncateToWidth(text, width, "…");
      if (clipped === text && baseRender) return baseRender(width);
      const rebuilt = new Text(clipped, 0, 0, bgFn()) as Text & { render?: (width: number) => string[] };
      const rebuiltRender = typeof rebuilt.render === "function" ? rebuilt.render.bind(rebuilt) : undefined;
      return rebuiltRender ? rebuiltRender(width) : [clipped];
    };
    return component;
  };
  const renderCall = (
    toolName: string,
    args: Record<string, unknown>,
    theme: any,
    context: XtrmToolRenderContext,
  ) => {
    if (context.executionStarted) context.state.startedAt ??= Date.now();
    // The pending row stays until a result renders. pi drops a box with no
    // lines, so an empty call row between execution start and the first result
    // made the whole row vanish while the tool ran. pi renders the call before
    // the result, so the first result hides this row through the shared state.
    if (context.isPartial && !context.state.resultShown) {
      const pending = getPrefs().ultracompact
        ? renderUltraPendingCall(theme, toolName, args)
        : renderPendingCall(toolName, args, theme, getPrefs().commandPreviewLines);
      const state = context.state;
      return {
        render: (width: number) => (state.resultShown ? [] : pending.render(width)),
        invalidate: () => pending.invalidate?.(),
      };
    }
    return toolRowText(theme, "");
  };
  const registerTool: typeof pi.registerTool = (definition) => {
    const renderResult = definition.renderResult;
    pi.registerTool(renderResult
      ? {
        ...definition,
        renderResult(result, options, theme, context) {
          (context.state as XtrmToolRenderState).resultShown = true;
          return renderResult.call(definition, result, options, theme, context);
        },
      }
      : definition);
  };
  // Meta fields must earn their slot (design contract §4). A fast call and a
  // small payload say nothing, so most rows end where their content ends and
  // the transcript stops looking like a filled-in form.
  const SLOW_CALL_MS = 1000;
  const slowMs = (ms: number | undefined) =>
    typeof ms === "number" && ms >= SLOW_CALL_MS ? formatDuration(ms) : undefined;
  // Settled: pi's measured duration. Running: live time since execution started
  // (never since the arguments began streaming, and never re-measured later).
  const renderDuration = (context: XtrmToolRenderContext) =>
    slowMs(context.durationMs ?? (context.isPartial && context.state.startedAt != null
      ? Date.now() - context.state.startedAt
      : undefined));
  // One slot for a diff's two numbers, so diff rows stay within two meta fields.
  const diffMeta = (additions: number, removals: number) => `+${additions} -${removals}`;

  registerTool({
    name: "bash",
    label: "bash",
    description: tools.bash.description,
    parameters: tools.bash.parameters,
    execute: tools.bash.execute,
    renderShell: "self",
    renderCall: (args, theme, context) =>
      renderCall("bash", args as Record<string, unknown>, theme, context),
    renderResult(result, { expanded, isPartial }, theme, context) {
      const details = (result.details ?? {}) as BashToolDetails;
      const args = context.args as Record<string, unknown>;
      const command = String(args.command ?? "");
      if (getPrefs().ultracompact && !expanded) {
        const hiddenCommands = hiddenLineCount(stripSetupPrefix(command));
        return toolRowText(theme, renderUltraRow(theme, {
          statusColor: isPartial ? "accent" : context.isError ? "error" : "success",
          verb: "Ran",
          noun: ULTRA_BASH_NOUN,
          subject: ultraBashSubject(command),
          primary: hiddenCommands > 0 ? `+${hiddenCommands} ${hiddenCommands === 1 ? "line" : "lines"}` : undefined,
          secondary: renderDuration(context),
        }));
      }
      if (isPartial) {
        return toolRowText(theme, renderBashTree(theme, "accent", command, [], undefined, getPrefs().commandPreviewLines, expanded));
      }
      const output = getTextContent(result as any);
      const outputLines = cleanOutputLines(output);
      const statusColor = context.isError ? "error" : "success";
      const visibleLines = expanded ? outputLines : outputLines.slice(-getPrefs().resultPreviewLines);
      const lineSummary = previewSummary(visibleLines.length, outputLines.length, "line", expanded);
      const text = renderBashTree(theme, statusColor, command, visibleLines, joinMeta([
        lineSummary,
        details.truncation?.truncated ? "truncated" : renderDuration(context),
      ]), getPrefs().commandPreviewLines, expanded);
      return toolRowText(theme, text);
    },
  });

  registerTool({
    name: "read",
    label: "read",
    description: tools.read.description,
    parameters: tools.read.parameters,
    execute: tools.read.execute,
    renderShell: "self",
    renderCall: (args, theme, context) =>
      renderCall("read", args as Record<string, unknown>, theme, context),
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (getPrefs().ultracompact && !expanded) {
        const ultraArgs = context.args as Record<string, unknown>;
        const base = shortenPath(String(ultraArgs.path ?? ""));
        const ultraRange = lineRange(ultraArgs.offset as number | undefined, ultraArgs.limit as number | undefined);
        const first = result.content[0];
        const ultraDetails = (result.details ?? {}) as ReadToolDetails;
        // The one-line row still says when the tool clipped a large file; the
        // same slot carries the image marker for a visual result.
        const ultraFlag = ultraDetails.truncation?.truncated
          ? `from ${ultraDetails.truncation.totalLines}`
          : !isPartial && first?.type === "image" ? "image" : undefined;
        return toolRowText(theme, renderUltraRow(theme, {
          statusColor: isPartial ? "accent" : context.isError ? "error" : "success",
          verb: "read",
          subject: ultraRange ? `${base}:${ultraRange}` : base,
          primary: ultraFlag,
          secondary: renderDuration(context),
        }));
      }
      if (isPartial) return toolRowText(theme, renderNamedToolTree(theme, "accent", "read", "loading"));
      const details = (result.details ?? {}) as ReadToolDetails;
      const args = context.args as Record<string, unknown>;
      const subjectBase = shortenPath(String(args.path ?? ""));
      const range = lineRange(args.offset as number | undefined, args.limit as number | undefined);
      const subject = range ? `${subjectBase}:${range}` : subjectBase;
      const first = result.content[0];
      if (first?.type === "image") {
        return toolRowText(theme, renderNamedToolTree(
          theme,
          "success",
          "read",
          subject,
          [],
          joinMeta(["image", renderDuration(context)]),
        ));
      }
      const textContent = getTextContent(result as any);
      const lines = textContent.split("\n");
      const totalLines = lines.length;
      const visibleLines = expanded ? lines : lines.slice(0, getPrefs().resultPreviewLines);
      const lineSummary = previewSummary(visibleLines.length, totalLines, "line", expanded);
      const text = renderNamedToolTree(
        theme,
        context.isError ? "error" : "success",
        "read",
        subject,
        totalLines > 0 ? visibleLines : [],
        joinMeta([
          lineSummary,
          details.truncation?.truncated ? `from ${details.truncation.totalLines}` : renderDuration(context),
        ]),
      );
      return toolRowText(theme, text);
    },
  });

  registerTool({
    name: "edit",
    label: "edit",
    description: tools.edit.description,
    parameters: tools.edit.parameters,
    execute: tools.edit.execute,
    renderShell: "self",
    renderCall: (args, theme, context) =>
      renderCall("edit", args as Record<string, unknown>, theme, context),
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (getPrefs().ultracompact && !expanded) {
        const ultraArgs = context.args as Record<string, unknown>;
        const ultraDetails = (result.details ?? {}) as EditToolDetails;
        const stats = ultraDetails.diff ? diffStats(ultraDetails.diff) : undefined;
        const ultraText = getTextContent(result as any);
        return toolRowText(theme, renderUltraRow(theme, {
          statusColor: isPartial ? "accent" : context.isError ? "error" : "success",
          verb: "edit",
          subject: shortenPath(String(ultraArgs.path ?? ""), 42),
          primary: context.isError || isPartial
            ? ultraText.split("\n")[0] || undefined
            : stats ? diffMeta(stats.additions, stats.removals) : undefined,
          secondary: renderDuration(context),
        }));
      }
      if (isPartial) return toolRowText(theme, renderNamedToolTree(theme, "accent", "edit", "applying"));
      const details = (result.details ?? {}) as EditToolDetails;
      const args = context.args as Record<string, unknown>;
      const path = String(args.path ?? "");
      const textContent = getTextContent(result as any);
      if (context.isError) {
        return toolRowText(theme, renderNamedToolTree(
          theme,
          "error",
          "edit",
          path,
          [],
          joinMeta([textContent.split("\n")[0], renderDuration(context)]),
        ));
      }
      const stats = details.diff ? diffStats(details.diff) : { additions: 0, removals: 0 };
      const text = renderNamedToolTree(
        theme,
        "success",
        "edit",
        path,
        details.diff ? renderRichDiffPreview(theme, details.diff, getPrefs().diffPreviewLines).split("\n") : [],
        joinMeta([diffMeta(stats.additions, stats.removals), renderDuration(context)]),
      );
      return toolRowText(theme, text);
    },
  });

  registerTool({
    name: "write",
    label: "write",
    description: tools.write.description,
    parameters: tools.write.parameters,
    execute: tools.write.execute,
    renderShell: "self",
    renderCall(args, theme, context) {
      const input = args as Record<string, unknown>;
      const state = context.state as XtrmToolRenderState;
      if (context.argsComplete && !state.writePreview) {
        state.writePreview = createWritePreview(String(input.path ?? ""), String(input.content ?? ""));
      }
      return renderCall("write", input, theme, context);
    },
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (getPrefs().ultracompact && !expanded) {
        const ultraArgs = context.args as Record<string, unknown>;
        const ultraContent = String(ultraArgs.content ?? "");
        const ultraPreview = (context.state as XtrmToolRenderState).writePreview;
        const ultraText = getTextContent(result as any);
        const primary = context.isError || isPartial
          ? ultraText.split("\n")[0] || undefined
          : ultraPreview?.kind === "updated"
            ? `+${ultraPreview.additions} -${ultraPreview.removals}`
            : ultraPreview?.kind === "created"
              ? `${ultraPreview.lineCount} lines`
              : ultraPreview?.kind === "unchanged"
                ? "no changes"
                : ultraContent ? `${lineCount(ultraContent)} lines` : undefined;
        return toolRowText(theme, renderUltraRow(theme, {
          statusColor: isPartial ? "accent" : context.isError ? "error" : "success",
          verb: "write",
          subject: shortenPath(String(ultraArgs.path ?? ""), 42),
          primary,
          secondary: renderDuration(context),
        }));
      }
      if (isPartial) return toolRowText(theme, renderNamedToolTree(theme, "accent", "write", "writing"));
      const args = context.args as Record<string, unknown>;
      const path = String(args.path ?? "");
      const content = String(args.content ?? "");
      const textContent = getTextContent(result as any);
      if (context.isError) {
        return toolRowText(theme, renderNamedToolTree(
          theme,
          "error",
          "write",
          path,
          [],
          joinMeta([textContent.split("\n")[0], renderDuration(context)]),
        ));
      }

      const preview = (context.state as XtrmToolRenderState).writePreview;
      if (preview?.kind === "unchanged") {
        return toolRowText(theme, renderNamedToolTree(
          theme,
          "success",
          "write",
          path,
          [],
          joinMeta(["no changes", renderDuration(context)]),
        ));
      }
      if (preview?.kind === "updated") {
        return toolRowText(theme, renderNamedToolTree(
          theme,
          "success",
          "write",
          path,
          preview.diff ? renderRichDiffPreview(theme, preview.diff, getPrefs().diffPreviewLines).split("\n") : [],
          joinMeta([diffMeta(preview.additions, preview.removals), renderDuration(context)]),
        ));
      }

      const lines = preview?.kind === "created" ? preview.lineCount : lineCount(content);
      const contentLines = content.split("\n");
      const visibleLines = !content ? [] : expanded ? contentLines : contentLines.slice(0, getPrefs().resultPreviewLines);
      const text = renderNamedToolTree(
        theme,
        "success",
        "write",
        path,
        visibleLines,
        joinMeta([
          previewSummary(visibleLines.length, lines, "line", expanded),
          renderDuration(context),
        ]),
      );
      return toolRowText(theme, text);
    },
  });

  registerTool({
    name: "find",
    label: "find",
    description: tools.find.description,
    parameters: tools.find.parameters,
    execute: tools.find.execute,
    renderShell: "self",
    renderCall: (args, theme, context) =>
      renderCall("find", args as Record<string, unknown>, theme, context),
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (getPrefs().ultracompact && !expanded) {
        const ultraArgs = context.args as Record<string, unknown>;
        const ultraText = getTextContent(result as any);
        const count = summarizeCount(ultraText);
        return toolRowText(theme, renderUltraRow(theme, {
          statusColor: isPartial ? "accent" : context.isError ? "error" : "success",
          verb: "find",
          subject: String(ultraArgs.pattern ?? ""),
          primary: !isPartial && !context.isError && count > 0 ? `${count} ${count === 1 ? "match" : "matches"}` : undefined,
          secondary: renderDuration(context),
        }));
      }
      if (isPartial) return toolRowText(theme, renderNamedToolTree(theme, "accent", "find", "searching"));
      const details = (result.details ?? {}) as FindToolDetails;
      const args = context.args as Record<string, unknown>;
      const textContent = getTextContent(result as any);
      const count = summarizeCount(textContent);
      const outputLines = count > 0 ? previewLines(textContent, expanded ? 10 : getPrefs().resultPreviewLines) : [];
      const text = renderNamedToolTree(
        theme,
        context.isError ? "error" : "success",
        "find",
        String(args.pattern ?? ""),
        outputLines,
        joinMeta([
          previewSummary(Math.min(outputLines.length, count), count, "match", expanded),
          details.resultLimitReached ? "limit reached" : renderDuration(context),
        ]),
      );
      return toolRowText(theme, text);
    },
  });

  registerTool({
    name: "grep",
    label: "grep",
    description: tools.grep.description,
    parameters: tools.grep.parameters,
    execute: tools.grep.execute,
    renderShell: "self",
    renderCall: (args, theme, context) =>
      renderCall("grep", args as Record<string, unknown>, theme, context),
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (getPrefs().ultracompact && !expanded) {
        const ultraArgs = context.args as Record<string, unknown>;
        const ultraText = getTextContent(result as any);
        const count = countPrefixedItems(ultraText, ["-- "]) || summarizeCount(ultraText);
        return toolRowText(theme, renderUltraRow(theme, {
          statusColor: isPartial ? "accent" : context.isError ? "error" : "success",
          verb: "grep",
          subject: String(ultraArgs.pattern ?? ""),
          primary: !isPartial && !context.isError && count > 0 ? `${count} ${count === 1 ? "match" : "matches"}` : undefined,
          secondary: renderDuration(context),
        }));
      }
      if (isPartial) return toolRowText(theme, renderNamedToolTree(theme, "accent", "grep", "searching"));
      const details = (result.details ?? {}) as GrepToolDetails;
      const args = context.args as Record<string, unknown>;
      const textContent = getTextContent(result as any);
      const count = countPrefixedItems(textContent, ["-- "]) || summarizeCount(textContent);
      const outputLines = textContent.length > 0 ? previewLines(textContent, expanded ? 12 : getPrefs().resultPreviewLines) : [];
      const text = renderNamedToolTree(
        theme,
        context.isError ? "error" : "success",
        "grep",
        String(args.pattern ?? ""),
        outputLines,
        joinMeta([
          previewSummary(Math.min(outputLines.length, count), count, "match", expanded),
          details.matchLimitReached ? "limit reached" : renderDuration(context),
        ]),
      );
      return toolRowText(theme, text);
    },
  });

  registerTool({
    name: "ls",
    label: "ls",
    description: tools.ls.description,
    parameters: tools.ls.parameters,
    execute: tools.ls.execute,
    renderShell: "self",
    renderCall: (args, theme, context) =>
      renderCall("ls", args as Record<string, unknown>, theme, context),
    renderResult(result, { expanded, isPartial }, theme, context) {
      if (getPrefs().ultracompact && !expanded) {
        const ultraArgs = context.args as Record<string, unknown>;
        const ultraText = getTextContent(result as any);
        const count = summarizeCount(ultraText);
        return toolRowText(theme, renderUltraRow(theme, {
          statusColor: isPartial ? "accent" : context.isError ? "error" : "success",
          verb: "ls",
          subject: shortenPath(String(ultraArgs.path ?? ".")),
          primary: !isPartial && !context.isError && count > 0 ? `${count} ${count === 1 ? "entry" : "entries"}` : undefined,
          secondary: renderDuration(context),
        }));
      }
      if (isPartial) return toolRowText(theme, renderNamedToolTree(theme, "accent", "ls", "listing"));
      const details = (result.details ?? {}) as LsToolDetails;
      const args = context.args as Record<string, unknown>;
      const textContent = getTextContent(result as any);
      const count = summarizeCount(textContent);
      const outputLines = count > 0 ? previewLines(textContent, expanded ? 12 : getPrefs().resultPreviewLines) : [];
      const text = renderNamedToolTree(
        theme,
        context.isError ? "error" : "success",
        "ls",
        shortenPath(String(args.path ?? ".")),
        outputLines,
        joinMeta([
          previewSummary(Math.min(outputLines.length, count), count, "entry", expanded),
          details.entryLimitReached ? "limit reached" : renderDuration(context),
        ]),
      );
      return toolRowText(theme, text);
    },
  });
}

// ============================================================================
// Main Extension
// ============================================================================

export default function xtrmUiExtension(
  pi: ExtensionAPI,
  // Test seam only (production pi calls with one argument): injected install
  // attempts let the session_start retry/warn wiring be exercised without
  // depending on this environment's theme/module state.
  options: { thinkingPreviewInstall?: () => Promise<void>; externalToolInstall?: () => Promise<void> } = {},
): void {
  const thinkingPreviewInstall = createThinkingPreviewInstallState(options.thinkingPreviewInstall ?? installThinkingPreviewPatch);
  // Warm-up attempt. It can fail while Pi's theme is not initialized yet (the
  // factory runs during resource loading, before initTheme()); session_start
  // below retries via ensureInstalled() before the first message renders.
  void thinkingPreviewInstall.ensureInstalled().catch(() => undefined);
  // Same treatment for the external tool frame patch: fire-and-forget at factory
  // time, retried on session_start. A silent factory-time failure must not leave
  // external tool rows rendering through pi's unpatched default path.
  const externalToolInstall = createThinkingPreviewInstallState(options.externalToolInstall ?? installExternalToolFramePatch);
  void externalToolInstall.ensureInstalled().catch(() => undefined);

  // ONE transformer: pi stores a single markdownTransformer per extension
  // (the runner collects one per extension and replace-assigns on re-register),
  // so splitting these into two calls silently disabled the first.
  //   1. a collapsed thinking row is fitted to the width (one line, always);
  //   2. assistant prose opens with the dot (continuation lines stay flush left:
  //      pi re-wraps paragraphs, so any indent would be reflowed away);
  //   3. headings gain the weight pi's colour-only heading style cannot give.
  pi.registerMarkdownTransformer((markdown, context) => {
    if (context.messageType !== "assistant") return markdown;
    const fitted = markdown.includes(THINKING_ROW_LABEL)
      ? fitThinkingRowToWidth(markdown, context.availableWidth)
      : markdown;
    const dotted = prefixAssistantDot(fitted);
    return boldMarkdownHeadings(dotted ?? fitted);
  });

  let prefs: XtrmUiPrefs = { ...DEFAULT_PREFS };
  const getPrefs = () => prefs;
  const setPrefs = (nextPrefs: XtrmUiPrefs) => {
    prefs = nextPrefs;
    activePrefsSnapshot = nextPrefs;
  };
  const getThinkingLevel = () => formatThinking(pi.getThinkingLevel());

  registerXtrmUiTools(pi, getPrefs);
  registerTurnSummary(pi);
  registerCommands(pi, getPrefs, setPrefs, getThinkingLevel);

  const refresh = (ctx: ExtensionContext) => {
    // Theme tokens are read lazily per render by the patched thinking rows and
    // external frames; record the live getter per ctx so a theme switch
    // mid-session reaches them without reinstalling a patch.
    rememberTheme(ctx as unknown as { ui?: { theme?: ThinkingThemeLike } });
    applyXtrmChrome(ctx, prefs, getThinkingLevel);
    applyThinkingChrome(ctx);
  };

  pi.on("session_start", async (_event, ctx) => {
    // thinkingToggleLatch is process-lifetime module state (the extension
    // factory is cached per process and the prototype patch installs once).
    // Reset it per session so a stale latch from an earlier session cannot
    // flip the first thinking block of a fresh session to the expanded raw
    // trace (xtrm-6ggil).
    thinkingToggleLatch.followsToggle = false;
    setPrefs(loadPrefs(ctx.sessionManager.getEntries() as Array<MaybeCustomEntry>));
    applyWorkingIndicator(ctx.ui);
    // Await the prototype patch BEFORE the first message can render: a
    // factory-time install failure (theme not initialized yet) must be
    // retried here, after Pi's theme controller has run initTheme(), or the
    // first thinking block renders through Pi's unpatched empty hidden label
    // (xtrm-3tus9). No-op once installed.
    await thinkingPreviewInstall.ensureInstalled().catch((error: unknown) => {
      // If BOTH the factory warm-up AND this session_start retry fail, the
      // prototype patch never installs and Pi's own hideThinkingBlock branch
      // renders an empty label instead of the collapsed one-liner. Surface
      // once per process so the operator sees a signal (silent .catch() is
      // exactly the regression this whole PR closes) — never throw here,
      // session_start must not fail because of this.
      if (!thinkingPreviewInstall.isInstalled()) {
        warnThinkingPreviewRetryFailedOnce(error, "thinking-preview", ctx.hasUI ? (line) => ctx.ui.notify(line, "warning") : undefined);
      }
    });
    // Thinking/editor chrome must not depend on external tool patch startup.
    refresh(ctx);
    // External tool rows: retry the frame patch before session_start returns.
    await externalToolInstall.ensureInstalled().catch((error: unknown) => {
      if (!externalToolInstall.isInstalled()) {
        warnExternalToolRetryFailedOnce(error, "external-tool-frame", ctx.hasUI ? (line) => ctx.ui.notify(line, "warning") : undefined);
      }
    });
  });

  // Pi 1.0 has no session_switch/session_fork events. /new, /resume and /fork
  // replace the runtime and emit session_start (reason new|resume|fork) with a
  // fresh ctx, so the session_start handler above already refreshes the chrome.
  // session_before_* would run against the outgoing ctx, which is invalidated.

  pi.on("model_select", async (_event, ctx) => {
    refresh(ctx);
  });

  pi.on("session_shutdown", async () => {
    // No-op: the prototype patches outlive the session, so the recorded theme
    // must survive too. The next session_start replaces it.
  });

  pi.on("input", async (event, ctx) => {
    rememberTheme(ctx as unknown as { ui?: { theme?: ThinkingThemeLike } });
    if (event.source === "extension") return { action: "continue" as const };
    if (!event.text.trim()) return { action: "continue" as const };
    if (event.text.startsWith("/") || event.text.startsWith("!")) return { action: "continue" as const };
    if (event.text.startsWith("› ")) return { action: "continue" as const };
    return event.images
      ? { action: "transform" as const, text: `› ${event.text}`, images: event.images }
      : { action: "transform" as const, text: `› ${event.text}` };
  });

  pi.on("context", async (event, ctx) => {
    rememberTheme(ctx as unknown as { ui?: { theme?: ThinkingThemeLike } });
    const messages = event.messages.map((message) => {
      if (message.role === "user" && typeof message.content === "string" && message.content.startsWith("› ")) {
        return { ...message, content: message.content.slice(2) };
      }
      if (message.role === "user" && Array.isArray(message.content)) {
        return {
          ...message,
          content: message.content.map((item, index) =>
            index === 0 && item.type === "text" && item.text.startsWith("› ")
              ? { ...item, text: item.text.slice(2) }
              : item
          ),
        };
      }
      return message;
    });
    return { messages };
  });
}
