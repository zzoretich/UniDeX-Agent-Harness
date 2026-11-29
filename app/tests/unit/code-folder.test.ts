// code:choose-folder (spec 2026-11-29-code-sidebar-folders D9): Code's Open folder… asks main for the macOS folder dialog.
// The page passes nothing; main shows the dialog on the app window, starting at home, and answers the folder picked or
// null. Nothing is read or written.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { OpenDialogOptions } from "electron";
import { CODE_FOLDER_DIALOG, chooseCodeFolder } from "../../src/main/services/code-folder";

const answer = (r: { canceled: boolean; filePaths: string[] }) => {
  const seen: OpenDialogOptions[] = [];
  return { seen, show: (o: OpenDialogOptions) => { seen.push(o); return Promise.resolve(r); } };
};

test("a picked folder comes back as its absolute path", async () => {
  const d = answer({ canceled: false, filePaths: ["/opt/projects/app"] });
  assert.equal(await chooseCodeFolder(d.show, "/home/u"), "/opt/projects/app");
  assert.deepEqual(d.seen, [CODE_FOLDER_DIALOG("/home/u")]);
});

test("Cancel, nothing picked or a relative path answer null", async () => {
  assert.equal(await chooseCodeFolder(answer({ canceled: true, filePaths: ["/opt/x"] }).show, "/home/u"), null);
  assert.equal(await chooseCodeFolder(answer({ canceled: false, filePaths: [] }).show, "/home/u"), null);
  assert.equal(await chooseCodeFolder(answer({ canceled: false, filePaths: ["rel/x"] }).show, "/home/u"), null);
});

test("the dialog picks one existing folder, starting at home, and makes none", () => {
  const o = CODE_FOLDER_DIALOG("/home/u");
  assert.deepEqual(o.properties, ["openDirectory"]);
  assert.equal(o.defaultPath, "/home/u");
  assert.equal(o.buttonLabel, "Open");
  assert.equal(o.title, "Open a folder in Code");
});
