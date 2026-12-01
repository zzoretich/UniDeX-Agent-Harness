import { App, Modal } from "obsidian";
import type { AgentHost } from "../data/agents";
import { BUILT_IN_NAMES, NAME_CONTROL_RE, NAME_MAX, NAME_RE, RESERVED_IDS, idFromName, newAgentArgs } from "../data/agentWriter";
import { dialogId } from "./spaces/SpaceDialogs";

/**
 * + New agent (spec 2026-11-29-agents-chat D18, §4.8): a name, the id made from it (agentWriter idFromName) shown under
 * the field, and a host picker only when both hosts are on (with one, the runtime takes the one that is on). The name is
 * the one text box (data entry). Create builds `aos agent new`'s argv and hands it to `onCreate`, the Agents tab's own
 * runner, with the id: the dialog writes and spawns nothing itself. It waits for the verdict, closes on success (the tab
 * then opens the new agent's chat and sends its first message, so it asks for its job), and on a refusal stays open with
 * the refusal's words (aos agent new's, or the app's when the Agents chat surface is off) and Create on again.
 */
export interface NewAgentOptions {
  /** The hosts that are on (aosConfig sessionHosts): none keeps Create off; both shows the host picker. */
  hosts: readonly AgentHost[];
  /** The ids already in use: every agent agents.json lists and every chat's id. `new` refuses them again. */
  taken: ReadonlySet<string>;
  /** Runs the argv; true only when the agent was made. */
  onCreate(args: string[], id: string): Promise<boolean>;
  /** Why the last Create was refused, as the tab recorded it. */
  failure?(): string | null;
  /** The Chief of Staff is set up: a new agent reports to it (it joins its team when it has one). */
  chief?: boolean;
}

/** What the tab does once `aos agent new` has made an agent, in this order (D18, §4.8; C4): it is marked as made (listed,
 *  never called gone, until agents.json lists it), its chat is selected, the agents list syncs in the background, and its
 *  first message is sent (`new` starts no turn; the agent's stub answers it by asking for its job). Selected first, so a
 *  refused send shows under the new agent's own composer. True when the message was sent. */
export interface AfterNewAgent {
  made(id: string): void;
  select(id: string): void;
  sync(): void;
  send(id: string): Promise<boolean>;
}
export async function afterNewAgent(id: string, d: AfterNewAgent): Promise<boolean> {
  d.made(id);
  d.select(id);
  d.sync();
  return d.send(id);
}

const HOST_LABEL: Record<AgentHost, string> = { claude: "Claude Code", codex: "Codex" };

export interface NewAgentCheck {
  /** The id the name gives, or null when none is left or `new` would refuse it by name. */
  id: string | null;
  /** Why Create is off; null when it is on. */
  reason: string | null;
}

/** What Create would make of the name: the id, and the first thing that keeps Create off. */
export function newAgentCheck(raw: string, taken: ReadonlySet<string>, hosts: readonly AgentHost[]): NewAgentCheck {
  const name = raw.trim();
  const made = idFromName(name);
  const off = (reason: string, id: string | null = made || null): NewAgentCheck => ({ id, reason });
  if (!name) return off("Name the agent: its id is made from the name.", null);
  if (name.length > NAME_MAX) return off(`A name is at most ${NAME_MAX} characters.`);
  if (NAME_CONTROL_RE.test(name)) return off("A name is one line, with no control character.");
  if (name.startsWith("-")) return off("A name cannot start with -.");
  if (!NAME_RE.test(name)) return off("This name cannot be used: start it with a letter or a digit.");
  if (!made) return off("No agent id can be made from this name: put a letter (a–z) in it.", null);
  if (RESERVED_IDS.includes(made)) return off(`${made} is a name the runtime keeps for itself: pick another.`, null);
  if (BUILT_IN_NAMES.includes(made)) return off(`${made} is a host's built-in agent: pick another name.`, null);
  if (taken.has(made)) return off(`An agent with the id ${made} already exists.`);
  if (!hosts.length) return off("No host is on: turn Claude Code or Codex on in Settings, then make an agent.");
  return { id: made, reason: null };
}

export class NewAgentModal extends Modal {
  constructor(app: App, private o: NewAgentOptions) { super(app); }

  onOpen(): void {
    const { contentEl, modalEl } = this;
    const hosts = this.o.hosts;
    const ids = { title: dialogId("newagent-title"), id: dialogId("newagent-id"), why: dialogId("newagent-why") };
    modalEl.addClass("mod-ag-newagent");
    modalEl.setAttr("role", "dialog");
    modalEl.setAttr("aria-modal", "true");
    modalEl.setAttr("aria-labelledby", ids.title);
    contentEl.empty();
    contentEl.addClass("aos-ag-newagent");
    contentEl.createEl("h3", { cls: "aos-ag-newtitle", text: "New agent", attr: { id: ids.title } });
    contentEl.createEl("p", {
      cls: "aos-ag-newsub",
      text: `Name it. It opens in its own chat, asks what its job is, and drafts its instructions on a card for you to approve.${this.o.chief ? " It reports to your Chief of Staff." : ""}`,
    });

    const nameField = contentEl.createEl("label", { cls: "aos-ag-newfield" });
    nameField.createSpan({ cls: "aos-ag-newlabel", text: "Name" });
    const name = nameField.createEl("input", {
      cls: "aos-ag-newname",
      attr: { type: "text", maxlength: String(NAME_MAX), placeholder: "Penny", autocomplete: "off", spellcheck: "false", "aria-describedby": `${ids.id} ${ids.why}` },
    });
    const idLine = contentEl.createDiv({ cls: "aos-ag-newid", attr: { id: ids.id } });

    // Both hosts on: the agent's file goes to the one picked (the runtime would take its configured default otherwise).
    let host: HTMLSelectElement | null = null;
    if (hosts.length > 1) {
      const hostField = contentEl.createEl("label", { cls: "aos-ag-newfield" });
      hostField.createSpan({ cls: "aos-ag-newlabel", text: "Host" });
      host = hostField.createEl("select", { cls: "dropdown aos-ag-newhost" });
      for (const h of hosts) host.createEl("option", { value: h, text: HOST_LABEL[h] });
      host.value = hosts[0];
    }

    const why = contentEl.createDiv({ cls: "aos-ag-newwhy", attr: { id: ids.why, "aria-live": "polite" } });
    const error = contentEl.createDiv({ cls: "aos-ag-newerror", attr: { role: "alert" } });
    const acts = contentEl.createDiv({ cls: "aos-ag-newacts" });
    const cancel = acts.createEl("button", { cls: "aos-ag-btn", text: "Cancel", attr: { type: "button" } });
    const create = acts.createEl("button", { cls: "aos-ag-btn aos-ag-primary aos-ag-newcreate", text: "Create", attr: { type: "button" } });

    let busy = false;
    const check = (): NewAgentCheck => newAgentCheck(name.value, this.o.taken, hosts);
    const update = (): void => {
      const c = check();
      idLine.setText(c.id ? `id ${c.id} · persona/agents/${c.id}/` : "id —");
      why.setText(c.reason ?? "");
      // The name is at fault once there is one and the reason is the name's, not the hosts'.
      const nameAtFault = !!name.value.trim() && !!c.reason && !/^No host/.test(c.reason);
      if (nameAtFault) name.setAttr("aria-invalid", "true"); else name.removeAttribute("aria-invalid");
      create.setText(busy ? "Creating…" : "Create");
      create.disabled = busy || !!c.reason;
      name.disabled = busy;
      if (host) host.disabled = busy;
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
        const picked = host ? (host.value as AgentHost) : null;
        ok = await this.o.onCreate(newAgentArgs(c.id, name.value.trim(), picked), c.id);
      } catch (e) {
        // A run that throws is a refusal like any other: Creating… never sticks.
        threw = e instanceof Error ? e.message : String(e);
      } finally {
        busy = false;
      }
      if (ok) { this.close(); return; }
      error.setText(this.o.failure?.() || (threw ? `The agent was not made: ${threw}` : "The agent was not made."));
      update();
      name.focus();
    };

    name.addEventListener("input", edited);
    host?.addEventListener("change", edited);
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
