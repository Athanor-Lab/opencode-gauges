/**
 * The window half of the plugin in OpenCode Desktop: the Session, Activity and plan cards in
 * a column at the right of the window. `bun run build:gui` bundles it into `gui/init.js`.
 */
import { askPauses, PAUSES_RETRY_S, PITSTOP_EVENT, PITSTOP_ID } from "../pause.js";
import { isFolderGone } from "../session.js";
import { PROVIDERS_EVENT, RPC_ID, SETTINGS_EVENT } from "../types.js";
import type { Task, Ui, WindowContext } from "./host.js";
import { activityLines, clockKey, planCard, sessionCard, sessionDetails } from "./model.js";
import { createProviderSettings } from "./provider-settings.js";
import { createStore, type ModelRef } from "./store.js";
import { createView } from "./view.js";

const TICK_S = 1;
/** How many ticks between two looks at the limits, while a reply is on. */
const LOOK_TICKS = 5;
/** Narrower windows keep their room for the conversation. */
const MIN_WINDOW = 960;
/** The dialog with everything about the session. */
const DETAILS = "session";
/** The page in Settings. */
const PAGE = "gauges";
/** What changes the context of a session. */
const CHANGES = new Set(["session.step.ended", "session.compaction.ended", "session.revert.committed", "session.model.selected"]);

declare const module: { exports: unknown };
declare const task: Task;

const plugin = require("@opencode/plugin") as { defineWindow(setup: (ctx: WindowContext) => void): unknown };
const ui = require("@opencode/ui") as Ui;

module.exports = plugin.defineWindow((ctx) => {
  const app = ctx.GetService("App");
  const server = ctx.GetService("Server");
  const models = ctx.GetService("Models");
  const layout = ctx.GetService("Layout");
  const tabs = ctx.GetService("Tabs");
  const hidden = ctx.GetService("Store").Value("column-hidden", false);
  const changed = ctx.CreateSignal();
  const dialog = ctx.GetService("Dialog");
  const { column, details } = createView(ui);
  /** Whether the window has room for the column, as last drawn. */
  let roomy = true;

  const store = createStore({
    api: {
      async get<T>(path: string) {
        const response = await server.RequestAsync("GET", path);
        return response.ok ? ((response.json ?? null) as T | null) : null;
      },
      async rpc<T>(method: "limits" | "prices" | "settings", input: object, directory: string | undefined) {
        let response = await server.RpcAsync(RPC_ID, method, input, directory ? { directory } : {});
        if (!response.ok && isFolderGone(response.json)) response = await server.RpcAsync(RPC_ID, method, input, {});
        return response.ok ? ((response.json as { output?: T } | undefined)?.output ?? null) : null;
      },
    },
    integrationOf: (providerID) =>
      models.List().find((model) => model.providerId === providerID)?.integration || providerID,
    changed: () => changed.Fire(),
    later: (seconds, run) => void task.delay(seconds, run),
    now: () => Date.now(),
  });

  const modelName = (ref: ModelRef) => models.Get(ref.providerID, ref.id)?.modelName ?? ref.id;

  function sessionOnScreen(): { id: string; server: string | undefined } | null {
    const route = app.Route();
    return route.kind === "session" && route.sessionId ? { id: route.sessionId, server: route.server } : null;
  }

  const providers = createProviderSettings(ui, server, task, changed, (event) => store.handle(PROVIDERS_EVENT, event));
  // Settings can have its own route with no folder. Keep the project it was opened from.
  let project: { directory?: string; server?: string } = {};
  function projectDirectory() {
    const id = store.routed();
    return (id && store.session(id)?.location.directory) || project.directory;
  }
  ctx.AddSettingsPage({
    id: PAGE,
    title: "Gauges",
    description: "Choose where each provider's limits come from in every window.",
    render: () => {
      changed.Version();
      return providers.render(projectDirectory(), project.server);
    },
  });

  function follow(): void {
    const route = app.Route();
    const keep = route.kind === "settings" && (!route.server || route.server === project.server);
    project = {
      directory: route.directory ?? (keep ? projectDirectory() : undefined),
      server: route.server ?? (keep ? project.server : undefined),
    };
    providers.reset();
    void store.open(sessionOnScreen()?.id, project.server);
  }

  for (const prefix of ["session.", "form.", "permission.", SETTINGS_EVENT, PROVIDERS_EVENT, PITSTOP_EVENT])
    server.OnEvent(prefix).Connect((event) => {
      if (event.type === PROVIDERS_EVENT) providers.reset();
      store.handle(event.type, event.data);
      const { sessionID } = event.data as { sessionID?: string };
      if (CHANGES.has(event.type) && sessionID === store.routed() && dialog.IsOpen(DETAILS)) void store.loadContext();
    });
  async function readStatus(): Promise<unknown> {
    const { ok, json } = await server.RpcAsync(PITSTOP_ID, "status", {});
    return ok ? (json as { output?: unknown } | undefined)?.output : undefined;
  }
  let nextPauses: unknown;
  function loadPauses(): void {
    task.cancel(nextPauses);
    void askPauses(readStatus, (status) => store.handle(PITSTOP_EVENT, status), (run) => (nextPauses = task.delay(PAUSES_RETRY_S, run)));
  }
  server.Connected.Connect((up) => {
    if (!up) return;
    follow();
    loadPauses();
  });
  models.Changed.Connect(() => {
    providers.reset();
    store.followProvider();
    changed.Fire();
  });

  const button = ctx.AddTitlebarItem({
    id: "toggle",
    alwaysInTitlebar: true,
    // The app draws a pressed pill like any other, so the icon tells whether the column shows.
    show: () =>
      sessionOnScreen() && roomy
        ? {
            label: "Limits",
            title: "Show or hide the session's limits",
            icon: hidden.Get() ? "layout-right" : "layout-right-partial",
            pressed: !hidden.Get(),
          }
        : null,
    run: () => toggle(),
  });
  function toggle(): void {
    hidden.Set(!hidden.Get());
    changed.Fire();
  }
  // Also when another window hides or shows it.
  hidden.Changed.Connect(() => {
    button.Refresh();
    changed.Fire();
  });
  app.RouteChanged.Connect(() => {
    follow();
    button.Refresh();
  });
  ctx.AddCommand({ id: "toggle", title: "Limits: show or hide the column", group: "Limits", run: toggle });
  ctx.AddCommand({
    id: "tokens",
    title: "Limits: short or full token numbers",
    group: "Limits",
    run: () => void store.toggleFullTokens(),
  });

  function showDetails(): void {
    if (!sessionOnScreen()) return;
    void store.loadContext();
    dialog.Open(DETAILS);
  }
  ctx.AddCommand({ id: "session", title: "Limits: show the session's details", group: "Limits", run: showDetails });
  ctx.AddCommand({ id: "providers", title: "Limits: configure providers", group: "Limits", run: () => layout.OpenSettings(PAGE) });
  ctx.AddDialog({
    id: DETAILS,
    title: "Session",
    size: "tall",
    render: (view) =>
      view.Memo("details", `${store.routed()}:${changed.Version()}`, () => {
        const data = sessionDetails(store, modelName, Date.now());
        return data ? details(data, Date.now()) : ui.col({});
      }),
  });

  ctx.AddSlot({
    id: "column",
    at: "window.right",
    render: (view, props) => {
      const shown = sessionOnScreen();
      const fits = !layout.Narrow() && (props.width ?? MIN_WINDOW) >= MIN_WINDOW;
      if (fits !== roomy) {
        roomy = fits;
        task.defer(() => button.Refresh());
      }
      if (!shown || hidden.Get() || !fits) return null;
      return view.Memo("column", `${shown.id}:${changed.Version()}`, () => {
        const now = Date.now();
        const limits = store.limits();
        return column(
          {
            session: sessionCard(store, modelName),
            activity: activityLines(store, now),
            plan: limits ? planCard(limits, now) : null,
          },
          (sessionID) => tabs.Open({ sessionId: sessionID, ...(shown.server ? { server: shown.server } : {}) }),
          showDetails,
        );
      });
    },
  });

  // Elapsed times move while something runs, and reset countdowns now and then. Idle or in
  // the background, nothing redraws.
  let focused = true;
  let drawnClock = "";
  let timer: unknown;
  let ticks = 0;
  function tick(): void {
    timer = task.delay(TICK_S, tick);
    if (!focused || hidden.Get() || !sessionOnScreen()) return;
    // Also while it waits: opencode-pitstop stops a reply because of numbers newer than these.
    if (store.idle()) ticks = 0;
    else if (++ticks % LOOK_TICKS === 0) void store.lookAtLimits();
    const clock = [clockKey(store.limits(), Date.now()), ...store.pauses(Date.now()).map(({ right }) => right)].join("|");
    if (!store.busy() && clock === drawnClock) return;
    drawnClock = clock;
    changed.Fire();
  }
  ctx.FocusChanged.Connect((now) => {
    focused = now;
    if (now) changed.Fire();
  });
  ctx.Disposing.Connect(() => {
    task.cancel(timer);
    task.cancel(nextPauses);
  });

  follow();
  loadPauses();
  tick();
});
