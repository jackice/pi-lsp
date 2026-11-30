import { describe, expect, it } from "vitest";
import {
  codePointColumnToUtf16,
  isWellFormed,
  lineText,
  splitLines,
  utf16ToCodePointColumn,
} from "../../src/core/positions.js";

describe("positions", () => {
  it("converts 1-based code point columns to UTF-16 offsets", () => {
    expect(codePointColumnToUtf16("const x = 1;", 1)).toEqual({ ok: true, character: 0 });
    expect(codePointColumnToUtf16("const x = 1;", 7)).toEqual({ ok: true, character: 6 });
    expect(codePointColumnToUtf16("abc", 4)).toEqual({ ok: true, character: 3 });
  });

  it("counts an emoji as one code point and two UTF-16 units", () => {
    const line = "const 😀 = 1;";
    expect(codePointColumnToUtf16(line, 8)).toEqual({ ok: true, character: 8 });
    expect(utf16ToCodePointColumn(line, 6)).toEqual({ ok: true, character: 7 });
    expect(utf16ToCodePointColumn(line, 8)).toEqual({ ok: true, character: 8 });
    expect(utf16ToCodePointColumn(line, 9)).toEqual({ ok: true, character: 9 });
  });

  it("rejects splitting a surrogate pair", () => {
    expect(utf16ToCodePointColumn("😀x", 1)).toMatchObject({ ok: false, error: { code: "E_POSITION" } });
  });

  it("rejects invalid surrogates and out-of-range columns", () => {
    expect(isWellFormed("a\uD800b")).toBe(false);
    expect(codePointColumnToUtf16("a\uD800b", 2)).toMatchObject({ ok: false });
    expect(codePointColumnToUtf16("abc", 5)).toMatchObject({ ok: false });
    expect(codePointColumnToUtf16("abc", 0)).toMatchObject({ ok: false });
    expect(utf16ToCodePointColumn("abc", 4)).toMatchObject({ ok: false });
  });

  it("strips CRLF from line text", () => {
    expect(splitLines("a\r\nb\r\n")).toEqual(["a", "b"]);
    expect(lineText("a\r\nb\r\n", 1)).toBe("a");
    expect(lineText("a\r\nb\r\n", 2)).toBe("b");
    expect(lineText("a", 2)).toBeUndefined();
  });
});
