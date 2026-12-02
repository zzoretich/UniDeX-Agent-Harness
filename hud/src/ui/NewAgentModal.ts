import { App, Modal } from "obsidian";
import type { AgentHost } from "../data/agents";
import { BUILT_IN_NAMES, NAME_MAX, nameRule, newAgentArgs } from "../data/agentWriter";
import { dialogId } from "./spaces/SpaceDialogs";
import { createFlow } from "./createFlow";

/**
 * + New agent (spec 2026-11-29-agents-chat D18, §4.8): a name, the id made from it (agentWriter idFromName) shown under
 * the field, and a host picker only when both hosts are on (with one, the runtime takes the one that is on). The name is
 * the one text box (data entry), checked by the name rule New group shares (agentWriter nameRule). Create builds `aos
 * agent new`'s argv and hands it to `onCreate`, the Agents tab's own runner, with the id (ui/createFlow.ts, New group's
 * flow too): the dialog writes and spawns nothing itself. It waits for the verdict, closes on success (the tab then opens
 * the new agent's chat and sends its first message, so it asks for its job), and on a refusal stays open with the
 * refusal's words (aos agent new's, or the app's when the Agents chat surface is off) and Create on again.
 */
export interface NewAgentOptions {
  /** The hosts that are on (aosConfig sessionHosts): none keeps Create off; both shows the host picker. */
  hosts: readonly AgentHost[];
  /** The ids already in use: every agent agents.json lists and every chat's id. `new` refuses them again. */
  taken: ReadonlySet<string>;
  /** The ids groups hold: `new` refuses those too (lib/agent-manage.js newAgent). */
  groups?: ReadonlySet<string>;
  /** The host `aos agent new` takes when none is named (aosConfig defaultAgentHost): the picker starts on it when it is on. */
  defaultHost?: AgentHost | null;
  /** Shows a refusal that came back after the dialog was closed (Escape while Creating…): the tab's notice. */
  notice?(text: string): void;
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

/** What Create would make of the name: the id, and the first thing that keeps Create off. The name rule is the one New
 *  group shares (agentWriter nameRule); then a host's built-in names, a group's id, an agent's, and the hosts. */
export function newAgentCheck(raw: string, taken: ReadonlySet<string>, hosts: readonly AgentHost[], groups: ReadonlySet<string> = new Set()): NewAgentCheck {
  const r = nameRule(raw, "agent");
  if (r.reason) return { id: r.id, reason: r.reason };
  const id = r.id as string;
  if (BUILT_IN_NAMES.includes(id)) return { id: null, reason: `${id} is a host's built-in agent: pick another name.` };
  if (groups.has(id)) return { id, reason: `${id} is a group's id: an agent needs a name no group has.` };
  if (taken.has(id)) return { id, reason: `An agent with the id ${id} already exists.` };
  if (!hosts.length) return { id, reason: "No host is on: turn Claude Code or Codex on in Settings, then make an agent." };
  return { id, reason: null };
}

export class NewAgentModal extends Modal {
  constructor(app: App, private o: NewAgentOptions) { super(app); }

  /** Closed (by Create, Cancel or Escape): a refusal after that goes to the tab's notice (createFlow). */
  private gone = false;

  onOpen(): void {
    this.gone = false;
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

    // Both hosts on: the agent's file goes to the one picked, which starts on the host `new` would take unasked.
    let host: HTMLSelectElement | null = null;
    if (hosts.length > 1) {
      const hostField = contentEl.createEl("label", { cls: "aos-ag-newfield" });
      hostField.createSpan({ cls: "aos-ag-newlabel", text: "Host" });
      host = hostField.createEl("select", { cls: "dropdown aos-ag-newhost" });
      for (const h of hosts) host.createEl("option", { value: h, text: HOST_LABEL[h] });
      host.value = this.o.defaultHost && hosts.includes(this.o.defaultHost) ? this.o.defaultHost : hosts[0];
    }

    const why = contentEl.createDiv({ cls: "aos-ag-newwhy", attr: { id: ids.why, "aria-live": "polite" } });
    const error = contentEl.createDiv({ cls: "aos-ag-newerror", attr: { role: "alert" } });
    const acts = contentEl.createDiv({ cls: "aos-ag-newacts" });
    const cancel = acts.createEl("button", { cls: "aos-ag-btn", text: "Cancel", attr: { type: "button" } });
    const create = acts.createEl("button", { cls: "aos-ag-btn aos-ag-primary aos-ag-newcreate", text: "Create", attr: { type: "button" } });

    const check = (): NewAgentCheck => newAgentCheck(name.value, this.o.taken, hosts, this.o.groups);
    const flow = createFlow({
      name, create, error, check, noun: "agent",
      draw: (busy) => {
        const c = check();
        idLine.setText(c.id ? `id ${c.id} · persona/agents/${c.id}/` : "id —");
        why.setText(c.reason ?? "");
        if (host) host.disabled = busy;
      },
      // The name is at fault for any reason but the hosts'.
      nameAtFault: (reason) => !/^No host/.test(reason),
      args: (id) => newAgentArgs(id, name.value.trim(), host ? (host.value as AgentHost) : null),
      onCreate: (args, id) => this.o.onCreate(args, id),
      failure: () => this.o.failure?.() ?? null,
      close: () => this.close(),
      gone: () => this.gone,
      notify: (text) => this.o.notice?.(text),
    });
    host?.addEventListener("change", flow.edited);
    cancel.addEventListener("click", () => this.close());
    name.focus();
  }

  onClose(): void { this.gone = true; this.contentEl.empty(); }
}
