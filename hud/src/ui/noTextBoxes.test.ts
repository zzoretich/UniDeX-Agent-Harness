import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";

// Spec 2026-09-24-settings-pickers D1: every setting is a toggle, a picker or a button. The runtime's drift test keeps
// every system setting pickable; this keeps the views from growing a text field again. An agent's profile holds to the
// same rule (agent-workspace D11, D17; agent-teams D12), and so does the Agents tab's side panel that took its blocks over
// (agents-chat D15: settings, working folders, a lead's team), with the seat pickers it shares in teams/ui.ts; the
// Channel's message box (teams/InteractPane.ts, drawn in a lead's panel) is data entry. A group's panel (its members, how it
// routes, its routines) is pickers and buttons too.
const VIEWS = [
  "src/views/SettingsTab.ts", "src/ui/pluginSettingRows.ts", "src/settings.ts", "src/views/teams/ui.ts",
  "src/views/agents/Panel.ts", "src/views/agents/GroupPanel.ts",
];

test("no text boxes in the Settings tab, the shared plugin rows, Obsidian's settings pane, the seat pickers and the Agents side panel", () => {
  for (const rel of VIEWS) {
    const src = fs.readFileSync(path.join(__dirname, "..", "..", rel), "utf8");
    for (const banned of ["addText(", "addTextArea(", "addSearch(", 'type: "text"', "createEl(\"input\", { attr: { type: \"text\"", "<textarea", 'createEl("textarea"']) {
      assert.ok(!src.includes(banned), `${rel} uses ${banned}`);
    }
  }
});
