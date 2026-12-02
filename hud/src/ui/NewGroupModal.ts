import { App, Modal } from "obsidian";
import { NAME_MAX, nameRule, newGroupArgs } from "../data/agentWriter";
import { dialogId } from "./spaces/SpaceDialogs";
import { createFlow } from "./createFlow";

/**
 * + New group (spec 2026-11-29-agents-chat D14, §4.6; ruling H4): a name, the id made from it by the name rule New agent
 * shares (agentWriter nameRule) shown under the field, and the members, one checkbox per agent of yours (agents.json). The
 * name is the one text box (data entry). Create builds `aos agent group new`'s argv (with --members only when some are
 * ticked) and hands it to `onCreate`, the Agents tab's own runner, with the id (ui/createFlow.ts, New agent's flow too):
 * the dialog writes and spawns nothing itself. It waits for the verdict, closes on success (the tab then selects the new
 * group), and on a refusal stays open with the refusal's words (the runtime's, or the app's when the Agents chat surface
 * is off) and Create on again. The Chief of Staff leads every group: it is never a member to pick.
 */
export interface NewGroupOptions {
  /** The Chief of Staff's name when it is set up, else null: a group made before it is set up answers only @names
   *  (final review F12). */
  chief?: string | null;
  /** Your agents agents.json lists: the members to pick from. */
  agents: readonly { id: string; name: string }[];
  /** The ids agents hold: every agent agents.json lists, every chat's id. `group new` refuses them again. */
  taken: ReadonlySet<string>;
  /** The ids groups hold. */
  groups: ReadonlySet<string>;
  /** Shows a refusal that came back after the dialog was closed (Escape while Creating…): the tab's notice. */
  notice?(text: string): void;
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

/** What Create would make of the name: the id, and the first thing that keeps Create off. The name rule is the one New
 *  agent shares (agentWriter nameRule); then a group's id, and an agent's. */
export function newGroupCheck(raw: string, taken: ReadonlySet<string>, groups: ReadonlySet<string>): NewGroupCheck {
  const r = nameRule(raw, "group");
  if (r.reason) return { id: r.id, reason: r.reason };
  const id = r.id as string;
  if (groups.has(id)) return { id, reason: `A group with the id ${id} already exists.` };
  if (taken.has(id)) return { id, reason: `${id} is an agent's id: a group needs a name no agent has.` };
  return { id, reason: null };
}

export class NewGroupModal extends Modal {
  constructor(app: App, private o: NewGroupOptions) { super(app); }

  /** Closed (by Create, Cancel or Escape): a refusal after that goes to the tab's notice (createFlow). */
  private gone = false;

  onOpen(): void {
    this.gone = false;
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
      text: this.o.chief === null
        ? "A group chat of your agents. Your Chief of Staff will lead it once it is set up; until then a message naming nobody gets no answer, and @name goes to that member only."
        : "A group chat of your agents. Your Chief of Staff leads it: a message naming nobody goes to it, and @name goes to that member only.",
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

    const check = (): NewGroupCheck => newGroupCheck(name.value, this.o.taken, this.o.groups);
    const flow = createFlow({
      name, create, error, check, noun: "group",
      draw: (busy) => {
        const c = check();
        idLine.setText(c.id ? `id ${c.id} · persona/groups/${c.id}/` : "id —");
        why.setText(c.reason ?? "");
        for (const b of boxes) b.disabled = busy;
      },
      args: (id) => newGroupArgs(id, name.value.trim(), boxes.filter((b) => b.checked).map((b) => b.value)),
      onCreate: (args, id) => this.o.onCreate(args, id),
      failure: () => this.o.failure?.() ?? null,
      close: () => this.close(),
      gone: () => this.gone,
      notify: (text) => this.o.notice?.(text),
    });
    for (const b of boxes) b.addEventListener("change", flow.edited);
    cancel.addEventListener("click", () => this.close());
    name.focus();
  }

  onClose(): void { this.gone = true; this.contentEl.empty(); }
}
