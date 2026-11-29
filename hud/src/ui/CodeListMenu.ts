// CodeListMenu — the small menu Code's sidebar opens from a right-click on a row or group, a group's ⋯, Shift-F10 or the
// Menu key,
// and the head's Open folder… (spec 2026-11-29-code-sidebar-folders D8, D10). One at a time; placed at the pointer or
// under its button and kept inside the window; ↑ ↓ Home End move, Enter or Space runs, Esc or a click outside closes and
// the focus goes back to where it was.

export interface ListMenuItem {
  id: string;
  label: string;
  disabled?: boolean;
  /** The item's tooltip: why it is off, or what it does. */
  title?: string;
  run(): void;
}

export type ListMenuEntry = ListMenuItem | "sep" | { header: string };

const MARGIN = 8;

export class CodeListMenu {
  private el: HTMLElement | null = null;
  private returnTo: HTMLElement | null = null;
  private refind: (() => HTMLElement | null) | null = null;
  private offs: Array<() => void> = [];

  /** `host`: the element the menu is drawn in (the sidebar). */
  constructor(private readonly host: HTMLElement) {}

  get isOpen(): boolean { return !!this.el; }

  /** Opens the menu at the pointer (`{x, y}`) or under `at`, with `label` for screen readers. `refind` finds the element
   *  to give the focus back to when the list was redrawn while the menu was open. */
  open(at: HTMLElement | { x: number; y: number }, entries: ListMenuEntry[], label: string, refind?: () => HTMLElement | null): void {
    this.close(false);
    this.refind = refind ?? null;
    const doc = this.host.ownerDocument;
    this.returnTo = at instanceof HTMLElement ? at : (doc.activeElement instanceof HTMLElement ? doc.activeElement : null);
    const el = this.host.createDiv({ cls: "aos-lm", attr: { role: "menu", "aria-label": label } });
    this.el = el;
    for (const e of entries) {
      if (e === "sep") { el.createDiv({ cls: "aos-lm-sep", attr: { role: "separator" } }); continue; }
      if ("header" in e) { el.createDiv({ cls: "aos-lm-head", text: e.header, attr: { role: "presentation" } }); continue; }
      const b = el.createEl("button", {
        cls: "aos-lm-item", text: e.label,
        attr: { type: "button", role: "menuitem", tabindex: "-1", "data-item": e.id, ...(e.title ? { title: e.title } : {}) },
      });
      if (e.disabled) { b.disabled = true; b.setAttr("aria-disabled", "true"); continue; }
      b.addEventListener("click", (ev) => { ev.stopPropagation(); this.close(false); e.run(); });
    }
    this.place(at);
    el.addEventListener("keydown", (ev) => this.key(ev));
    const outside = (ev: MouseEvent): void => { if (this.el && !this.el.contains(ev.target as Node)) this.close(false); };
    const away = (): void => this.close(false);
    doc.addEventListener("mousedown", outside, true);
    doc.defaultView?.addEventListener("resize", away);
    doc.defaultView?.addEventListener("blur", away);
    this.offs = [
      () => doc.removeEventListener("mousedown", outside, true),
      () => doc.defaultView?.removeEventListener("resize", away),
      () => doc.defaultView?.removeEventListener("blur", away),
    ];
    this.items()[0]?.focus();
  }

  /** Closes it; `refocus` puts the focus back where it was before it opened. */
  close(refocus = true): void {
    for (const off of this.offs) off();
    this.offs = [];
    if (!this.el) return;
    this.el.remove();
    this.el = null;
    const back = this.returnTo?.isConnected ? this.returnTo : this.refind?.() ?? null;
    this.returnTo = null;
    this.refind = null;
    if (refocus && back) back.focus();
  }

  private items(): HTMLButtonElement[] {
    return this.el ? Array.from(this.el.querySelectorAll<HTMLButtonElement>("button.aos-lm-item:not(:disabled)")) : [];
  }

  private key(ev: KeyboardEvent): void {
    const items = this.items();
    const i = items.indexOf(ev.target as HTMLButtonElement);
    const go = (n: number): void => { ev.preventDefault(); items[(n + items.length) % items.length]?.focus(); };
    if (ev.key === "ArrowDown") go(i + 1);
    else if (ev.key === "ArrowUp") go(i < 0 ? items.length - 1 : i - 1);
    else if (ev.key === "Home") go(0);
    else if (ev.key === "End") go(items.length - 1);
    else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); this.close(true); }
    else if (ev.key === "Tab") { ev.preventDefault(); this.close(true); }
  }

  /** At the pointer, or under the button (above it when there is no room below), inside the window. */
  private place(at: HTMLElement | { x: number; y: number }): void {
    const el = this.el;
    const win = this.host.ownerDocument.defaultView;
    if (!el || !win) return;
    const anchor = at instanceof HTMLElement ? at.getBoundingClientRect() : null;
    let x = anchor ? anchor.left : at instanceof HTMLElement ? 0 : at.x;
    let y = anchor ? anchor.bottom + 4 : at instanceof HTMLElement ? 0 : at.y;
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    if (x + r.width > win.innerWidth - MARGIN) x = Math.max(MARGIN, win.innerWidth - MARGIN - r.width);
    if (y + r.height > win.innerHeight - MARGIN) y = Math.max(MARGIN, (anchor ? anchor.top - 4 : y) - r.height);
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
  }
}
