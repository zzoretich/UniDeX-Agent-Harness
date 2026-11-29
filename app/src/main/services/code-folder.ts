// code:choose-folder (spec 2026-11-29-code-sidebar-folders D9): Code's Open folder… asks main for the macOS folder dialog.
// The page passes nothing (no default path) and learns only the folder the person picked, or null on Cancel; nothing is
// read or written here. A Code terminal can already start in any existing folder (services/pty.ts folderRefusal), so the
// path opens nothing new.

import * as path from "node:path";
import type { OpenDialogOptions, OpenDialogReturnValue } from "electron";

export type ShowFolderDialog = (opts: OpenDialogOptions) => Promise<OpenDialogReturnValue>;

/** The dialog: one existing folder, starting at home; it makes none. */
export function CODE_FOLDER_DIALOG(home: string): OpenDialogOptions {
  return { title: "Open a folder in Code", buttonLabel: "Open", defaultPath: home, properties: ["openDirectory"] };
}

/** The folder picked, as an absolute path, or null (Cancel, nothing picked). */
export async function chooseCodeFolder(show: ShowFolderDialog, home: string): Promise<string | null> {
  const r = await show(CODE_FOLDER_DIALOG(home));
  const picked = r.canceled ? null : r.filePaths[0] ?? null;
  return picked && path.isAbsolute(picked) ? picked : null;
}
