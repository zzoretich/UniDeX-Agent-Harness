'use strict';
/**
 * invisible.js — the one set of characters that can hide text or reorder it, which the Agents chat never lets through
 * to the user's eyes or into a rule (spec 2026-11-29-agents-chat §4.3, §4.4): the C0 and C1 controls but the line feed,
 * DEL, the soft hyphen (U+00AD), the Arabic letter mark (U+061C), the zero-width characters and bidi marks
 * (U+200B-U+200F), the bidi embeddings and overrides (U+202A-U+202E), the word joiner and invisible operators
 * (U+2060-U+2064), the bidi isolates (U+2066-U+2069) and the byte-order mark (U+FEFF). Its users: agent-approve.js (a
 * card's body and detail; an instructions card's text, which keeps its tabs; commandRefusal and pathRefusal) and
 * agent-ask.js (todo_add).
 *
 *   strip(text, { keepTab })  →  the text without them; with keepTab the tab stays.
 *   hasInvisible(text)        →  whether the text holds one (the tab counts).
 *   INVISIBLE                 →  the set as a global regex (the tab in it).
 */

const INVISIBLE = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const BUT_TAB = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
const ANY = new RegExp(INVISIBLE.source);

/** See the module comment. */
function strip(text, { keepTab = false } = {}) {
  return String(text).replace(keepTab ? BUT_TAB : INVISIBLE, '');
}

/** See the module comment. */
function hasInvisible(text) {
  return ANY.test(String(text));
}

module.exports = { strip, hasInvisible, INVISIBLE };
