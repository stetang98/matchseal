import { QvacError } from "./errors.js";

export const MAX_NOTE_CHARACTERS = 4_000;
export const MAX_NOTE_BYTES = 8_000;

const FORBIDDEN_UNICODE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\uFDD0-\uFDEF\uFFFE\uFFFF]/u;
const UNPAIRED_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

export function assertBoundedLocalInput(value: string): void {
  if (
    value.length === 0 ||
    value.length > MAX_NOTE_CHARACTERS ||
    Buffer.byteLength(value, "utf8") > MAX_NOTE_BYTES ||
    FORBIDDEN_UNICODE.test(value) ||
    UNPAIRED_SURROGATE.test(value)
  ) {
    throw new QvacError("QVAC_INPUT_INVALID", "Local input is outside the accepted bounds.");
  }
}
