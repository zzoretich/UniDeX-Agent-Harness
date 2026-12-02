// threads.ts — the tests' whole-thread readers (not the app's: the tab reads a chat only through ChatTails, which never
// reads one whole). A fixture vault's chats as rows, by id, uncapped, or by their last rows.
import * as path from "path";
import { fs } from "../../host";
import { AGENTS_DIR, AGENT_ID_RE, CHAT_WINDOW, ParsedThread, ThreadRow, parseThread, tailThread, threadPath } from "../agentThreads";

const EMPTY = (): ParsedThread => ({ rows: [], torn: 0, skipped: 0 });

/** A thread from the vault at `vaultRoot`; with `last`, only its last rows. Missing, unreadable or a bad id reads as empty. */
export function readThread(vaultRoot: string, id: string, o: { group?: boolean; last?: number } = {}): ParsedThread {
  if (!AGENT_ID_RE.test(id)) return EMPTY();
  const file = path.join(vaultRoot, threadPath(id, o));
  try {
    const last = o.last && o.last > 0 ? Math.floor(o.last) : 0;
    if (!last) return parseThread(fs.readFileSync(file, "utf8"));
    const { rows, torn, skipped } = tailThread(fs, file, last);
    return { rows, torn, skipped };
  } catch { return EMPTY(); }
}

/** Every agent with a chat folder in the vault, by id. */
export function threadIds(vaultRoot: string): string[] {
  try {
    return fs.readdirSync(path.join(vaultRoot, AGENTS_DIR), { withFileTypes: true }).filter((e) => e.isDirectory() && AGENT_ID_RE.test(e.name)).map((e) => e.name).sort();
  } catch { return []; }
}

/** The newest `window` rows, in order, and how many came before them. */
export function threadView(rows: readonly ThreadRow[], window = CHAT_WINDOW): { rows: ThreadRow[]; older: number } {
  const start = Math.max(0, rows.length - Math.max(0, Math.floor(window)));
  return { rows: rows.slice(start), older: start };
}
