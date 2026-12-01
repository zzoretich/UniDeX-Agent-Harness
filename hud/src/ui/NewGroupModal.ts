import { App, Modal } from "obsidian";
import { NAME_CONTROL_RE, NAME_MAX, NAME_RE, RESERVED_IDS, groupIdFrom, idFromName, newGroupArgs } from "../data/agentWriter";
import { dialogId } from "./spaces/SpaceDialogs";

/**
 * + New group (spec 2026-11-29-agents-chat D14, §4.6; ruling H4): a name, the id made from it (agentWriter groupIdFrom, as
 * New agent's) shown under the field, and the members, one checkbox per agent of yours (agents.json). The name is the one
 * text box (data entry). Create builds `aos agent group new`'s argv (with --members only when some are ticked) and hands
 * it to `onCreate`, the Agents tab's own runner, with the id: the dialog writes and spawns nothing itself. It waits for
 * the verdict, closes on success (the tab then selects the new group), and on a refusal stays open with the refusal's
 * words (the runtime's, or the app's when the Agents chat surface is off) and Create on again. The Chief of Staff leads
 * every group: it is never a member to pick.
 */
export interface NewGroupOptions {
  /** Your agents agents.json lists: the members to pick from. */
  agents: readonly { id: string; name: string }[];
  /** The ids agents hold: every agent agents.json lists, every chat's id. `group new` refuses them again. */
  taken: ReadonlySet<string>;
  /** The ids groups hold. */
  groups: ReadonlySet<string>;
  /** Runs the argv; true only when the group was made. */
  onCreate(args: string[], id: string): Promise<boolean>;
  /** Why the last Create was refused, as the tab recorded it. */
  failure?(): string | null;
}

export interface NewGroupCheck {
  /** The id the name gives, or null when none is left or it is reserved. */
  id: string | null;
  /** Why Create is off; null when it is on. */
  reason: string | null;
}

/** What Create would make of the name: the id, and the first thing that keeps Create off. */
export function newGroupCheck(raw: string, taken: ReadonlySet<string>, groups: ReadonlySet<string>): NewGroupCheck {
  const name = raw.trim();
  const made = idFromName(name);
  const off = (reason: string, id: string | null = made || null): NewGroupCheck => ({ id, reason });
  if (!name) return off("Name the group: its id is made from the name.", null);
  if (name.length > NAME_MAX) return off(`A name is at most ${NAME_MAX} characters.`);
  if (NAME_CONTROL_RE.test(name)) return off("A name is one line, with no control character.");
  if (name.startsWith("-")) return off("A name cannot start with -.");
  if (!NAME_RE.test(name)) return off("This name cannot be used: start it with a letter or a digit.");
  if (!made) return off("No group id can be made from this name: put a letter (a–z) in it.", null);
  if (RESERVED_IDS.includes(made) || !groupIdFrom(name)) return off(`${made} is a name the runtime keeps for itself: pick another.`, null);
  if (groups.has(made)) return off(`A group with the id ${made} already exists.`);
  if (taken.has(made)) return off(`${made} is an agent's id: a group needs a name no agent has.`);
  return { id: made, reason: null };
}

export class NewGroupModal extends Modal {
  constructor(app: App, private o: NewGroupOptions) { super(app); }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    const ids = { title: dialogId("newgroup-title"), id: dialogId("newgroup-id"), why: dialogId("newgroup-why"), members: dialogId("newgroup-members") };
    modalEl.addClass("mod-ag-newgroup");
    modalEl.setAttr("role", "dialog");
    modalEl.setAttr("aria-modal", "true");
    modalEl.setAttr("aria-labelledby", ids.title);
    contentEl.empty();
    contentEl.addClass("aos-ag-newagent");
    contentEl.addClass("aos-ag-newgroup");
    contentEl.createEl("h3", { cls: "aos-ag-newtitle", text: "New group", attr: { id: ids.title } });
    contentEl.createEl("p", {
      cls: "aos-ag-newsub",
      text: "A group chat of your agents. Your Chief of Staff leads it: a message naming nobody goes to it, and @name goes to that member only.",
    });

    const nameField = contentEl.createEl("label", { cls: "aos-ag-newfield" });
    nameField.createSpan({ cls: "aos-ag-newlabel", text: "Name" });
    const name = nameField.createEl("input", {
      cls: "aos-ag-newname",
      attr: { type: "text", maxlength: String(NAME_MAX), placeholder: "The crew", autocomplete: "off", spellcheck: "false", "aria-describedby": `${ids.id} ${ids.why}` },
    });
    const idLine = contentEl.createDiv({ cls: "aos-ag-newid", attr: { id: ids.id } });

    // The members: one checkbox per agent of yours, in a labelled group (a fieldset's role, without its default look).
    const field = contentEl.createDiv({ cls: "aos-ag-newfield aos-ag-newmembers", attr: { role: "group", "aria-labelledby": ids.members } });
    field.createSpan({ cls: "aos-ag-newlabel", text: "Members", attr: { id: ids.members } });
    const boxes: HTMLInputElement[] = [];
    if (!this.o.agents.length) field.createDiv({ cls: "aos-ag-newnone", text: "No agents of yours yet: the Chief of Staff answers here alone until you add one in the group's panel." });
    for (const a of this.o.agents) {
      const row = field.createEl("label", { cls: "aos-ag-newmember" });
      const box = row.createEl("input", { attr: { type: "checkbox" }, value: a.id });
      row.createSpan({ cls: "aos-ag-newmembername", text: a.name });
      if (a.name !== a.id) row.createSpan({ cls: "aos-ag-newmemberid", text: a.id });
      boxes.push(box);
    }

    const why = contentEl.createDiv({ cls: "aos-ag-newwhy", attr: { id: ids.why, "aria-live": "polite" } });
    const error = contentEl.createDiv({ cls: "aos-ag-newerror", attr: { role: "alert" } });
    const acts = contentEl.createDiv({ cls: "aos-ag-newacts" });
    const cancel = acts.createEl("button", { cls: "aos-ag-btn", text: "Cancel", attr: { type: "button" } });
    const create = acts.createEl("button", { cls: "aos-ag-btn aos-ag-primary aos-ag-newcreate", text: "Create", attr: { type: "button" } });

    let busy = false;
    const check = (): NewGroupCheck => newGroupCheck(name.value, this.o.taken, this.o.groups);
    const update = (): void => {
      const c = check();
      idLine.setText(c.id ? `id ${c.id} · persona/groups/${c.id}/` : "id —");
      why.setText(c.reason ?? "");
      if (name.value.trim() && c.reason) name.setAttr("aria-invalid", "true"); else name.removeAttribute("aria-invalid");
      create.setText(busy ? "Creating…" : "Create");
      create.disabled = busy || !!c.reason;
      name.disabled = busy;
      for (const b of boxes) b.disabled = busy;
    };
    const edited = (): void => { error.setText(""); update(); };
    const submit = async (): Promise<void> => {
      const c = check();
      if (busy || c.reason || !c.id) return;
      busy = true;
      error.setText("");
      update();
      let ok = false;
      let threw: string | null = null;
      try {
        ok = await this.o.onCreate(newGroupArgs(c.id, name.value.trim(), boxes.filter((b) => b.checked).map((b) => b.value)), c.id);
      } catch (e) {
        // A run that throws is a refusal like any other: Creating… never sticks.
        threw = e instanceof Error ? e.message : String(e);
      } finally {
        busy = false;
      }
      if (ok) { this.close(); return; }
      error.setText(this.o.failure?.() || (threw ? `The group was not made: ${threw}` : "The group was not made."));
      update();
      name.focus();
    };

    name.addEventListener("input", edited);
    for (const b of boxes) b.addEventListener("change", () => error.setText(""));
    // Enter in the name field is Create, only while Create is on (an IME's Enter composes a character).
    name.addEventListener("keydown", (e: KeyboardEvent) => {
      if (e.key !== "Enter" || e.isComposing) return;
      e.preventDefault();
      if (!create.disabled) void submit();
    });
    cancel.addEventListener("click", () => this.close());
    create.addEventListener("click", () => void submit());
    update();
    name.focus();
  }

  onClose(): void { this.contentEl.empty(); }
}
