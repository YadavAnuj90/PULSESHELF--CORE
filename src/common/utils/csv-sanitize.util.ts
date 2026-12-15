const FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;
const VALID_NEGATIVE_NUMBER_RE = /^-\d+(\.\d+)?$/;

/**
 * Neutralizes CSV/Excel formula injection (DDE/macro payloads starting with =, +, -, @, \t, \r)
 * by prefixing a single quote while preserving valid negative numbers like -125.50.
 */
export function sanitizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  const raw = String(value);
  if (raw.length === 0) return "";
  if (VALID_NEGATIVE_NUMBER_RE.test(raw.trim())) {
    return raw;
  }
  if (FORMULA_TRIGGER_RE.test(raw)) {
    return `'${raw}`;
  }
  return raw;
}

export function toSafeCsvRow(cells: unknown[]): string {
  return cells
    .map((cell) => `"${sanitizeCsvCell(cell).replaceAll('"', '""')}"`)
    .join(",");
}
