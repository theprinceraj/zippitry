// A cell starting with one of these may run as a formula in a spreadsheet.
const FORMULA_START = /^[=+\-@\t\r\n＝＋－＠]/;

// One CSV line (RFC 4180). Every cell is quoted, and a formula is made text with a leading `'`.
export const csvRow = (cells: string[]) =>
  `${cells
    .map((cell) => `"${(FORMULA_START.test(cell) ? `'${cell}` : cell).replaceAll('"', '""')}"`)
    .join(",")}\r\n`;
