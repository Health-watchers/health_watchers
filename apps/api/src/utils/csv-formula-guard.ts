/**
 * Neutralizes CSV formula injection (CWE-1236).
 *
 * A cell value beginning with `=`, `+`, `-`, `@`, a tab, or a carriage return
 * is interpreted as a formula by Excel/Sheets/LibreOffice when the CSV is
 * opened, letting staff-entered free text (names, addresses, notes) execute
 * as a formula — including exfiltration via e.g. `=WEBSERVICE(...)`. Prefixing
 * with a single apostrophe forces spreadsheet apps to treat the cell as text
 * while leaving the value visually/semantically unchanged for plain CSV
 * consumers (the apostrophe is not part of the CSV value itself, only a
 * spreadsheet-import convention).
 */
const FORMULA_TRIGGER_CHARS = new Set(['=', '+', '-', '@', '\t', '\r']);

export function neutralizeCsvFormula(value: string): string {
  if (value.length === 0) return value;
  return FORMULA_TRIGGER_CHARS.has(value[0]!) ? `'${value}` : value;
}
