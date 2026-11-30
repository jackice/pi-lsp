export interface PositionError {
  code: "E_POSITION";
  message: string;
}

export type PositionResult = { ok: true; character: number } | { ok: false; error: PositionError };

/** 把 1-based Unicode code point 列转换为 0-based UTF-16 code unit 偏移。 */
export function codePointColumnToUtf16(lineText: string, column: number): PositionResult {
  if (!Number.isInteger(column) || column < 1) {
    return { ok: false, error: { code: "E_POSITION", message: `column must be >= 1: ${column}` } };
  }
  if (!isWellFormed(lineText)) {
    return { ok: false, error: { code: "E_POSITION", message: "line contains an invalid surrogate pair" } };
  }
  let remaining = column - 1;
  let index = 0;
  while (remaining > 0 && index < lineText.length) {
    const code = lineText.charCodeAt(index);
    if (index + 1 < lineText.length) {
      const next = lineText.charCodeAt(index + 1);
      if (isHighSurrogate(code) && isLowSurrogate(next)) {
        index += 1;
      }
    }
    index += 1;
    remaining -= 1;
  }
  if (remaining > 0) {
    return { ok: false, error: { code: "E_POSITION", message: `column ${column} exceeds line length` } };
  }
  return { ok: true, character: index };
}

/** 把 0-based UTF-16 code unit 偏移转换为 1-based code point 列。 */
export function utf16ToCodePointColumn(lineText: string, character: number): PositionResult {
  if (!Number.isInteger(character) || character < 0 || character > lineText.length) {
    return { ok: false, error: { code: "E_POSITION", message: `character out of range: ${character}` } };
  }
  if (!isWellFormed(lineText)) {
    return { ok: false, error: { code: "E_POSITION", message: "line contains an invalid surrogate pair" } };
  }
  if (
    character > 0 &&
    character < lineText.length &&
    isHighSurrogate(lineText.charCodeAt(character - 1)) &&
    isLowSurrogate(lineText.charCodeAt(character))
  ) {
    return { ok: false, error: { code: "E_POSITION", message: "position splits a surrogate pair" } };
  }
  let codePoints = 0;
  for (let index = 0; index < character; index += 1) {
    const code = lineText.charCodeAt(index);
    if (isHighSurrogate(code) && index + 1 < character && isLowSurrogate(lineText.charCodeAt(index + 1))) index += 1;
    codePoints += 1;
  }
  return { ok: true, character: codePoints + 1 };
}

export function splitLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
}

export function lineText(text: string, line: number): string | undefined {
  if (!Number.isInteger(line) || line < 1) return undefined;
  const lines = splitLines(text);
  return lines[line - 1];
}

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function isWellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isHighSurrogate(code)) {
      if (index + 1 >= text.length || !isLowSurrogate(text.charCodeAt(index + 1))) return false;
      index += 1;
    } else if (isLowSurrogate(code)) {
      return false;
    }
  }
  return true;
}
