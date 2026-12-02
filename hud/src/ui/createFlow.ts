// createFlow.ts — the Create flow New agent and New group share (spec 2026-11-29-agents-chat D18, §4.6; Task 16 fix F3).
// The dialog draws its own fields and lines; this wires its name field and Create button to one runner: Create (and Enter
// in the name field, never an IME's composing Enter) builds the argv from the check's id and hands it to `onCreate`, the
// Agents tab's runner, waits for the verdict with the dialog busy, closes it on success, and on a refusal (or a run that
// throws, which is a refusal like any other) shows the tab's words, or "The <noun> was not made", with Create on again
// and the keyboard back in the name field. Typing clears the refusal. A refusal that comes back after the dialog was
// closed (Escape while Creating…) goes to the tab's notice instead. No runtime import of obsidian here.

/** What a dialog hands its Create flow. */
export interface CreateFlow {
  name: HTMLInputElement;
  create: HTMLButtonElement;
  /** The refusal line. */
  error: HTMLElement;
  /** What Create would make now: the id, or why it is off. */
  check(): { id: string | null; reason: string | null };
  /** Redraws the dialog's own lines and fields; `busy` while a Create runs. */
  draw(busy: boolean): void;
  /** The argv for the id the check gave (it throws on a value the surface would refuse). */
  args(id: string): string[];
  /** Runs the argv; true only when it was made. */
  onCreate(args: string[], id: string): Promise<boolean>;
  /** Why the last Create was refused, as the tab recorded it. */
  failure?(): string | null;
  /** "agent" or "group", in "The <noun> was not made". */
  noun: string;
  /** Whether a reason is the name's fault (the name field is marked invalid); all of them when left out. */
  nameAtFault?(reason: string): boolean;
  close(): void;
  /** Whether the dialog was closed (Escape, Cancel) while Create ran: a verdict that comes after is shown by `notify`. */
  gone?(): boolean;
  /** Shows a refusal that came back after the dialog closed (the tab's notice for a failed action). */
  notify?(text: string): void;
}

/** Wires the flow and draws the dialog once; `edited` is what a field other than the name calls when it changes. */
export function createFlow(f: CreateFlow): { edited(): void } {
  let busy = false;
  const update = (): void => {
    const c = f.check();
    if (f.name.value.trim() && c.reason && (f.nameAtFault?.(c.reason) ?? true)) f.name.setAttr("aria-invalid", "true"); else f.name.removeAttribute("aria-invalid");
    f.create.setText(busy ? "Creating…" : "Create");
    f.create.disabled = busy || !!c.reason;
    f.name.disabled = busy;
    f.draw(busy);
  };
  const edited = (): void => { f.error.setText(""); update(); };
  const submit = async (): Promise<void> => {
    const c = f.check();
    if (busy || c.reason || !c.id) return;
    busy = true;
    f.error.setText("");
    update();
    let ok = false;
    let threw: string | null = null;
    try {
      ok = await f.onCreate(f.args(c.id), c.id);
    } catch (e) {
      // A run that throws is a refusal like any other: Creating… never sticks.
      threw = e instanceof Error ? e.message : String(e);
    } finally {
      busy = false;
    }
    const gone = f.gone?.() ?? false;
    if (ok) { if (!gone) f.close(); return; }
    const refusal = f.failure?.() || (threw ? `The ${f.noun} was not made: ${threw}` : `The ${f.noun} was not made.`);
    // Closed while it ran (T7): no dialog is left to show it in, so the tab's notice does.
    if (gone) { f.notify?.(refusal); return; }
    f.error.setText(refusal);
    update();
    f.name.focus();
  };
  f.name.addEventListener("input", edited);
  // Enter in the name field is Create, only while Create is on (an IME's Enter composes a character).
  f.name.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.isComposing) return;
    e.preventDefault();
    if (!f.create.disabled) void submit();
  });
  f.create.addEventListener("click", () => void submit());
  update();
  return { edited };
}
