import { expect, test, type Page } from "@playwright/test";
import { RAIL_ORDER, content, drawer, emulateViewport, openTab, resizeHud, useApp } from "./harness";

// Every tab draws into one content area. A tab must never leave its own layout on it for the next one: in 1.4.0 the Term
// deck's classes (aos-term, aos-term-deck: a row) stayed after a visit to Term, and every tab after it was laid out in a
// row until the app restarted. Read-only.

const app = useApp();
const C = () => content(app().win);
interface Box { x: number; y: number; width: number; height: number }
/** The first match's box in the content area, read in the page in one step and polled until it has one. A tab redraws
 *  whole as its reads land (Agents does when the agents sync or `aos agent list` answers, later on a slower machine), and
 *  a box read in two steps (find the element, then measure it) from an element a redraw replaced in between is null: so
 *  was the panel's on CI. */
const box = async (win: Page, selector: string): Promise<Box> => {
  const read = { box: null as Box | null };
  await expect.poll(async () => {
    read.box = await content(win).evaluate((root, s) => {
      const el = root.querySelector(s);
      if (!el || !el.getClientRects().length) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, width: r.width, height: r.height };
    }, selector);
    return read.box;
  }, { message: `${selector} has no box` }).not.toBeNull();
  return read.box as Box;
};

test("after Code and Agents, the content area carries none of their classes", async () => {
  const { win } = app();
  await openTab(win, "agent-teams");
  await openTab(win, "term");
  for (const t of RAIL_ORDER.filter((x) => x !== "term" && x !== "agent-teams")) {
    await openTab(win, t);
    const cls = ((await C().getAttribute("class")) ?? "").split(/\s+/);
    expect(cls, t).toContain("aos-wb-content");
    expect(cls.filter((c) => c.startsWith("aos-term") || c === "aos-at" || c.startsWith("aos-aw") || c.startsWith("aos-ag")), t).toEqual([]);
  }
});

test("after a visit to Code, the tabs keep their layout: lists beside their reading panes, toolbars above their lists", async () => {
  const { win } = app();
  await openTab(win, "term");

  // Notifications and Proposals: the list on the left, the reading pane beside it, both under the head.
  for (const t of ["notifications", "proposals"]) {
    await openTab(win, t);
    const list = await box(win, ".aos-split-list");
    const pane = await box(win, ".aos-split-detail");
    expect(list.x + list.width).toBeLessThanOrEqual(pane.x + 1);
    expect(Math.abs(list.y - pane.y)).toBeLessThan(8);
  }

  // Files (files-finder D6): the sidebar on the left, the toolbar above the view, both beside it.
  await openTab(win, "files");
  const side = await box(win, ".aos-fx-side");
  const bar = await box(win, ".aos-fx-bar");
  const view = await box(win, ".aos-fx-view");
  expect(side.x + side.width).toBeLessThanOrEqual(view.x + 1);
  expect(bar.y + bar.height).toBeLessThanOrEqual(view.y + 1);
  expect(Math.abs(bar.x - view.x)).toBeLessThan(2);

  // To-Do: one list, every row starting at the same left edge.
  await openTab(win, "todo");
  const xs = await C().locator(".aos-td-row").evaluateAll((rows) => rows.map((r) => Math.round(r.getBoundingClientRect().x)));
  expect(xs.length).toBeGreaterThan(2);
  expect(new Set(xs).size).toBe(1);

  // Agents (agents-chat D3): the list on the left, the chat beside it, the side panel on the right, all on one row with
  // no header above.
  await openTab(win, "agent-teams");
  const list = await box(win, ".aos-ag-list");
  const chat = await box(win, ".aos-ag-main");
  const aside = await box(win, ".aos-ag-panel");
  expect(list.x + list.width).toBeLessThanOrEqual(chat.x + 1);
  expect(chat.x + chat.width).toBeLessThanOrEqual(aside.x + 1);
  expect(Math.abs(list.y - chat.y)).toBeLessThan(2);
  expect(Math.abs(chat.y - aside.y)).toBeLessThan(2);
  expect(await C().locator(".aos-aw-head").count()).toBe(0);
});

test("after a visit to Code, Spaces keeps its three panes side by side, and below 1100 px folds the right pane under the dossier (spaces-redesign D3)", async () => {
  const h = app();
  const { win } = h;
  await openTab(win, "term");
  await openTab(win, "spaces");
  await expect(C().locator(".aos-spc-right .aos-spc-history")).toBeVisible();
  const noSideScroll = () => C().evaluate((el) => el.scrollWidth <= el.clientWidth + 1);
  // 1480 px is wider than CI's screen, which the window cannot outgrow: the wide layout is measured in an emulated viewport.
  let undo = await emulateViewport(win, { width: 1480, height: 920 });
  try {
    // The list (≈260 px) · the dossier (flex) · the right pane (≈300 px), on one row under nothing.
    const list = await box(win, ".aos-spc-list");
    const centre = await box(win, ".aos-spc-centre");
    const right = await box(win, ".aos-spc-right");
    expect(list.x + list.width).toBeLessThanOrEqual(centre.x + 1);
    expect(centre.x + centre.width).toBeLessThanOrEqual(right.x + 1);
    expect(Math.abs(list.y - centre.y)).toBeLessThan(2);
    expect(Math.abs(centre.y - right.y)).toBeLessThan(2);
    expect(list.width).toBeGreaterThanOrEqual(240);
    expect(list.width).toBeLessThanOrEqual(300);
    expect(right.width).toBeGreaterThanOrEqual(260);
    expect(right.width).toBeLessThanOrEqual(340);
    expect(centre.width).toBeGreaterThan(right.width);
    expect(await noSideScroll()).toBe(true);
    // The dossier's actions sit on the left, not spread across the header.
    const head = await box(win, ".aos-spc-head");
    const acts = await box(win, ".aos-spc-actions");
    expect(acts.x - head.x).toBeLessThan(40);
  } finally {
    await undo();
  }
  try {
    // The window's narrowest (its minWidth, 960 px) is under 1100: HISTORY and LINKED move under the dossier, the list
    // stays at the left. The 760 px step (the list above) is below what the app's window allows.
    await resizeHud(h.app, { width: 960, height: 700 });
    await expect.poll(async () => {
      const c = await box(win, ".aos-spc-centre");
      const r = await box(win, ".aos-spc-right");
      return r.y >= c.y + c.height - 1 && Math.abs(r.x - c.x) < 2;
    }).toBe(true);
    const l = await box(win, ".aos-spc-list");
    const c = await box(win, ".aos-spc-centre");
    expect(l.x + l.width).toBeLessThanOrEqual(c.x + 1);
    expect(await noSideScroll()).toBe(true);
  } finally {
    await resizeHud(h.app, { width: 1480, height: 920 });
  }
  undo = await emulateViewport(win, { width: 1480, height: 920 });
  try {
    await expect.poll(async () => (await box(win, ".aos-spc-right")).y - (await box(win, ".aos-spc-centre")).y).toBeLessThan(2);
  } finally {
    await undo();
  }
});

test("Agents in a narrow tab (the window at its narrowest, a drawer open beside it): the chat keeps its width, and the panel goes under the list and the chat (agents-chat D3)", async () => {
  const h = app();
  const { win } = h;
  await openTab(win, "agent-teams");
  try {
    // 960 px (the window's minWidth) less the rail and What's new's 320 px drawer leaves the tab about 550 px. Three panes
    // in a row left the chat none: on CI's 1024 px screen with Getting started open, the composer had no width at all.
    await resizeHud(h.app, { width: 960, height: 700 });
    await win.locator('.aos-wb-railfoot [data-action="help"]').click();
    await win.locator('.aos-tour-menu [data-key="whats-new"]').click();
    await expect(drawer(win).locator(".aos-tour-whatsnew")).toBeVisible();
    await expect.poll(async () => {
      const c = await box(win, ".aos-ag-main");
      return (await box(win, ".aos-ag-panel")).y >= c.y + c.height - 1;
    }).toBe(true);
    const list = await box(win, ".aos-ag-list");
    const chat = await box(win, ".aos-ag-main");
    const form = await box(win, ".aos-ag-compose");
    const aside = await box(win, ".aos-ag-panel");
    // The list and the chat side by side, the chat wide enough to read its cards and type in.
    expect(list.x + list.width).toBeLessThanOrEqual(chat.x + 1);
    expect(Math.abs(list.y - chat.y)).toBeLessThan(2);
    expect(chat.width).toBeGreaterThanOrEqual(240);
    expect(form.width).toBeGreaterThanOrEqual(180);
    expect(form.x + form.width).toBeLessThanOrEqual(chat.x + chat.width + 1);
    // The panel under both, across the tab, which scrolls to it; nothing runs out sideways.
    expect(Math.abs(aside.x - list.x)).toBeLessThan(2);
    expect(aside.x + aside.width).toBeLessThanOrEqual(chat.x + chat.width + 1);
    expect(await C().locator(".aos-ag-body").evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    // The list's foot (+ New agent, + New group, + New team: the tour's agents.new and agents.groups) wraps inside the list,
    // each button with a box of its own.
    const foot = await box(win, ".aos-ag-listacts");
    expect(foot.x + foot.width).toBeLessThanOrEqual(list.x + list.width + 1);
    for (const anchor of ["agents-new", "agents-groups"]) {
      const b = await box(win, `[data-tour="${anchor}"]`);
      expect(b.width * b.height, anchor).toBeGreaterThan(0);
      expect(b.x + b.width, anchor).toBeLessThanOrEqual(list.x + list.width + 1);
    }
  } finally {
    const close = drawer(win).locator(".aos-wb-draweractions a", { hasText: "✕" });
    if (await close.count()) await close.click();
    await resizeHud(h.app, { width: 1480, height: 920 });
  }
});
