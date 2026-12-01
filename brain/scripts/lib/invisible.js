'use strict';
/**
 * invisible.js — the one set of characters that can hide text or reorder it, which the Agents chat never lets through
 * to the user's eyes or into a rule (spec 2026-11-29-agents-chat §4.3, §4.4): the C0 and C1 controls but the line feed,
 * DEL, the soft hyphen (U+00AD), the combining grapheme joiner (U+034F), the Arabic letter mark (U+061C), the Hangul
 * fillers (U+115F, U+1160, U+3164, U+FFA0), the Mongolian vowel separator (U+180E), the zero-width characters and bidi
 * marks (U+200B-U+200F), the bidi embeddings and overrides (U+202A-U+202E), the word joiner and invisible operators
 * (U+2060-U+2064), the bidi isolates (U+2066-U+2069), the variation selectors (U+FE00-U+FE0F, U+E0100-U+E01EF: together
 * they can carry any bytes, so both go, and an emoji's presentation with them), the byte-order mark (U+FEFF) and the tag
 * characters (U+E0000-U+E007F, which can spell out hidden ASCII). Its users: agent-approve.js (a card's body and detail;
 * an instructions card's text, which keeps its tabs; commandRefusal and pathRefusal) and agent-ask.js (todo_add).
 *
 *   strip(text, { keepTab })  →  the text without them; with keepTab the tab stays.
 *   hasInvisible(text)        →  whether the text holds one (the tab counts).
 *
 * The patterns are not exported: a shared global regex would carry its lastIndex from one caller's .test() to the next.
 */

/* eslint-disable no-misleading-character-class -- each code point is a member of its own: a combining one is matched, and dropped, alone */
const ALL = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const BUT_TAB = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\u3164\uFE00-\uFE0F\uFEFF\uFFA0\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}]/gu;
const ANY = new RegExp(ALL.source, 'u');
/* eslint-enable no-misleading-character-class */

/** See the module comment. */
function strip(text, { keepTab = false } = {}) {
  return String(text).replace(keepTab ? BUT_TAB : ALL, '');
}

/** See the module comment. */
function hasInvisible(text) {
  return ANY.test(String(text));
}

module.exports = { strip, hasInvisible };
