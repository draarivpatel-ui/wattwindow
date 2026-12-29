// WattWindow shared CSV formula-injection neutralization.
// Single sanitizeCSVCell helper used by every CSV exporter (schedule, summary,
// sensitivity) so the OWASP contract is identical everywhere.
// Pure function: no DOM, no state, no randomness.
//
// Contract:
//   1. Strict plain finite numeric literals (e.g. -8.2682, 0.00, 1e3, +4.5)
//      pass through unchanged. A valid number literal is not a formula
//      injection vector; spreadsheet apps parse it as a number, not a formula.
//   2. Any other cell whose first non-whitespace character is a formula
//      trigger is prefixed with a single quote so spreadsheet applications
//      treat it as text. Triggers covered:
//        ASCII:    =  +  -  @  tab  CR  LF
//        Full-width: U+FF1D (fullwidth equals) U+FF0B (fullwidth plus)
//                    U+FF0D (fullwidth minus) U+FF20 (fullwidth at)
//      Leading whitespace before a trigger does not evade neutralization.

// ASCII formula trigger characters per the OWASP CSV Injection cheatsheet.
const ASCII_TRIGGERS = new Set(['=', '+', '-', '@', '\t', '\r', '\n']);

// Full-width formula trigger equivalents recognized by some spreadsheet
// locale configurations: U+FF0B, U+FF0D, U+FF1D, U+FF20.
const FULLWIDTH_TRIGGERS = new Set(['＋', '－', '＝', '＠']);

// Matches a strict plain finite numeric literal: optional sign, digits with
// optional fractional part (or leading-dot fraction), optional exponent.
// No leading/trailing whitespace, no hex, no Infinity, no NaN.
const STRICT_NUMERIC = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/;

function isStrictFiniteNumericLiteral(s) {
  if (s.length === 0) return false;
  if (!STRICT_NUMERIC.test(s)) return false;
  return Number.isFinite(Number(s));
}

export function sanitizeCSVCell(value) {
  const s = String(value);
  // Strict finite numeric literals are safe: they parse as numbers.
  if (isStrictFiniteNumericLiteral(s)) return s;
  if (s.length === 0) return s;
  // Tab, CR, and LF are themselves formula triggers: if the very first
  // character is one of them, neutralize immediately.
  if (ASCII_TRIGGERS.has(s[0]) || FULLWIDTH_TRIGGERS.has(s[0])) return "'" + s;
  // Otherwise check the first non-whitespace character: leading spaces before
  // a trigger do not evade neutralization.
  const firstNonWs = s.search(/\S/);
  if (firstNonWs === -1) return s; // all-whitespace: nothing to trigger
  const ch = s[firstNonWs];
  if (ASCII_TRIGGERS.has(ch) || FULLWIDTH_TRIGGERS.has(ch)) return "'" + s;
  return s;
}
