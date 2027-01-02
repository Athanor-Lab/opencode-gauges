/** @jsxImportSource @opentui/solid */
import { afterEach, expect, test } from "bun:test";
import { createRoot } from "solid-js";
import { createLimits } from "./limits.js";
import { createLimitsReader } from "./reader.js";
import { testSettings } from "../scripts/test-settings.js";
import { createContext, draw, FOOTER_WIDTH, tokens, type PretendedContext } from "./test-sidebar.js";
import plugin from "./tui.js";
import type { QuotaState } from "./types.js";

const LIMITS: QuotaState = {
  name: "Claude",
  rows: [{ id: "week", label: "Weekly \u00b7 all models", percent: 77, resetsAt: null, severity: "warning" }],
  plan: "Ultra",
  fetchedAtMs: Date.now(),
  error: null,
};

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

/** Starts the plugin, with a session on screen unless it is left out. */
async function start(pretended: PretendedContext, sessionID: string | null = "main") {
  if (sessionID) {
    pretended.addSession({ id: sessionID });
    pretended.setRoute({ type: "session", sessionID });
  }
  createRoot((dispose) => {
    const { setup } = plugin as unknown as { setup: (context: unknown) => () => void };
    const stop = setup(pretended.context);
    stops.push(() => (stop(), dispose()));
  });
  await Bun.sleep(5);
}

test("puts the plan at the bottom and the session above", async () => {
  const pretended = createContext();
  pretended.server.limits = () => LIMITS;
  await start(pretended);
  expect(pretended.server.asked).toEqual([{ id: "claude-agent", maxAgeMs: 300_000 }]);

  const content = await draw(pretended, () => pretended.slots["sidebar.content"]!({ sessionID: "main" }));
  expect(await content.title()).toBe("Session");
  const footer = await draw(pretended, () => pretended.slots["sidebar.footer"]!({ sessionID: "main" }), FOOTER_WIDTH);
  expect(await footer.title()).toBe("Claude plan");
  expect(await footer.rows()).toHaveLength(4);
});

test("says when opencode-pitstop lets the work go on, from the start and after a change", async () => {
  const pretended = createContext();
  const stop = { limit: { label: "5-hour limit", percent: 98 }, sinceMs: Date.now(), untilMs: Date.now() + 7_830_000, sessions: ["main"] };
  pretended.server.pitstop = { stops: [stop] };
  await start(pretended);
  pretended.setStore("active", "main", true);
  const content = await draw(pretended, () => pretended.slots["sidebar.content"]!({ sessionID: "main" }));
  const text = async () => {
    await content.screen.renderOnce();
    return content.screen.captureCharFrame();
  };
  expect(await text()).toMatch(/\u2016 stopped +5-hour 98% . *\n. +resumes at .+ in 2h 10m/);
  expect(await text()).not.toContain("working");
  pretended.emit("rpc.opencode-pitstop.changed", { stops: [] });
  expect(await text()).not.toContain("stopped");
  expect(await text()).toContain("working");
});

test("has no plan's card for a provider without limits", async () => {
  const pretended = createContext();
  await start(pretended);
  const footer = await draw(pretended, () => pretended.slots["sidebar.footer"]!({ sessionID: "main" }), FOOTER_WIDTH);
  expect(await footer.rows()).toEqual([]);
});

test("fetches once per prompt, when the reply ends", async () => {
  const pretended = createContext();
  await start(pretended);
  pretended.setStore("messages", "main", [{ id: "prompt-1", type: "user", time: { created: 1 } }] as never);
  pretended.server.asked.length = 0;
  pretended.emit("session.tool.success", { sessionID: "main", id: "a" });
  pretended.emit("session.execution.succeeded", { sessionID: "main" });
  pretended.emit("session.execution.succeeded", { sessionID: "main" });
  expect(pretended.server.asked).toEqual([{ id: "claude-agent", maxAgeMs: 15_000 }]);
});

test("/quota shows the limits in a notification", async () => {
  const pretended = createContext();
  pretended.server.limits = () => LIMITS;
  await start(pretended);
  pretended.run("quota");
  expect(pretended.toasts[0]).toMatchObject({ title: "Claude plan", variant: "info" });
  expect(pretended.toasts[0]!.message).toContain("77%");
});

test("/quota and the sidebar follow a custom Meridian session, /quota-now refreshes it", async () => {
  const pretended = createContext();
  const context = {
    integration: { connection: { active: async () => undefined, resolve: async () => undefined } },
    options: { meridian: ["team-proxy"] },
    provider: { get: async () => ({ data: { settings: { baseURL: "https://proxy.example.com/v1", apiKey: "x" } } }) },
  };
  const read = createLimitsReader(context, createLimits({ file: null }), testSettings().store);
  let reading: ReturnType<typeof read> | undefined;
  const rpc = pretended.context.client.rpc;
  pretended.context.data.location.provider.list = () => [{ id: "team-proxy", integrationID: "shared-login" }];
  pretended.context.client.rpc = (input) => ({
    ...rpc(input),
    limits: ({ id, maxAgeMs, providerID }) => (reading = read(id, maxAgeMs, providerID)),
  });
  const realFetch = globalThis.fetch;
  let utilization = 0.42;
  globalThis.fetch = (async () => Response.json({ buckets: [{ type: "five_hour", utilization }] })) as unknown as typeof fetch;
  try {
    pretended.addSession({ id: "main", model: { id: "claude-opus-5-6", providerID: "team-proxy" } });
    pretended.setRoute({ type: "session", sessionID: "main" });
    await start(pretended, null);
    await reading;
    const footer = await draw(pretended, () => pretended.slots["sidebar.footer"]!({ sessionID: "main" }), FOOTER_WIDTH);
    expect(await footer.title()).toBe("Meridian");
    pretended.run("quota");
    expect(pretended.toasts[0]?.message).toContain("42%");
    utilization = 0.73;
    await pretended.run("quota-now");
    expect(pretended.toasts[1]?.message).toContain("73%");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("switching folders asks for the new session's quota even when both use the same provider ID", async () => {
  const app = createContext();
  const model = { providerID: "team-proxy", id: "claude-fable-5-2" };
  app.addSession({ id: "one", model, location: { directory: "/one" } });
  app.addSession({ id: "two", model, location: { directory: "/two" } });
  app.context.data.location.provider.list = ({ directory }) =>
    directory === "/opened-here" ? [] : [{ id: "team-proxy", integrationID: "shared-login" }];
  const rpc = app.context.client.rpc;
  app.context.client.rpc = (input) => ({
    ...rpc(input),
    limits: async ({ id }, options) => {
      const directory = options?.location.directory;
      const percent = directory === "/one" ? 42 : 73;
      return { state: id === "shared-login" ? { ...LIMITS, rows: [{ ...LIMITS.rows[0]!, percent }] } : null };
    },
  });
  app.setRoute({ type: "session", sessionID: "one" });
  await start(app, null);
  app.run("quota");
  expect(app.toasts[0]?.message).toContain("42%");
  app.setRoute({ type: "session", sessionID: "two" });
  app.run("quota");
  expect(app.toasts[1]?.message).toContain("on their way");
  await Bun.sleep(5);
  app.run("quota");
  expect(app.toasts[2]?.message).toContain("73%");
});

test("a session whose folder was deleted has the limits of the window's folder", async () => {
  const app = createContext();
  app.addSession({ id: "main", model: { id: "gpt", providerID: "team" }, location: { directory: "/deleted" } });
  // OpenCode knows nothing of a folder that isn't there.
  app.context.data.location.provider.list = (({ directory }: { directory: string }) =>
    directory === "/deleted" ? undefined : [{ id: "team", integrationID: "shared-login" }]) as never;
  const asked: unknown[] = [];
  const rpc = app.context.client.rpc;
  app.context.client.rpc = (input) => ({
    ...rpc(input),
    limits: async ({ id }, options) => {
      asked.push([id, options?.location?.directory]);
      if (options?.location) throw { _tag: "LocationNotFoundError", message: "Location not found: /deleted" };
      return { state: LIMITS };
    },
  });
  await start(app, null);
  app.setRoute({ type: "session", sessionID: "main" });
  await Bun.sleep(5);
  app.run("quota");
  expect(app.toasts[0]?.message).toContain("77%");
  expect(asked).toEqual([
    ["shared-login", "/deleted"],
    ["shared-login", undefined],
  ]);
});

test("a late reading for a deleted folder cannot undo a change in the window's folder", async () => {
  const app = createContext();
  const first = Promise.withResolvers<{ state: QuotaState }>();
  const rpc = app.context.client.rpc;
  let calls = 0;
  app.context.client.rpc = (input) => ({
    ...rpc(input),
    limits: async (_, options) => {
      if (options?.location) throw { _tag: "LocationNotFoundError" };
      return ++calls === 1 ? first.promise : { state: null };
    },
  });
  await start(app);
  app.emit("rpc.opencode-gauges.providers", { providerID: "claude-agent" });
  first.resolve({ state: LIMITS });
  await Bun.sleep(5);
  app.run("quota");
  expect(app.toasts[0]?.message).not.toContain("77%");
  expect(calls).toBe(2);
});

test("a folder that is only starting isn't asked about elsewhere", async () => {
  const app = createContext();
  const folders: unknown[] = [];
  const rpc = app.context.client.rpc;
  app.context.client.rpc = (input) => ({
    ...rpc(input),
    limits: async (_, options) => {
      folders.push(options?.location?.directory);
      throw { _tag: "RpcError", type: "rpc.unavailable" };
    },
  });
  await start(app);
  expect(folders).toEqual(["/project"]);
});

test("a provider named constructor has no reading until the server answers", async () => {
  const app = createContext();
  await start(app, null);
  app.addSession({ id: "main", model: { id: "opus", providerID: "constructor" } });
  app.setRoute({ type: "session", sessionID: "main" });
  app.run("quota");
  expect(app.toasts[0]?.message).toContain("on their way");
});

test("/quota says why there is nothing to show", async () => {
  const pretended = createContext();
  await start(pretended, null);
  pretended.run("quota");
  pretended.addSession({ id: "main" });
  pretended.setRoute({ type: "session", sessionID: "main" });
  // The answer comes a moment later, and then says that there are no limits.
  pretended.run("quota");
  await Bun.sleep(5);
  pretended.run("quota");
  expect(pretended.toasts.map((toast) => toast.message)).toEqual([
    "Open a session to see its limits",
    "The limits are on their way, try again in a moment",
    "This provider doesn't tell its limits",
  ]);
});

test("the commands are grouped like their titles", async () => {
  const pretended = createContext();
  await start(pretended);
  expect(pretended.commands.map(({ group, slash }) => [group, slash.name])).toEqual([
    ["Limits", "quota"],
    ["Limits", "quota-now"],
    ["Limits", "quota-session"],
    ["Limits", "quota-refresh"],
    ["Limits", "quota-tokens"],
    ["Limits", "quota-providers"],
  ]);
  let options: string[] = [];
  pretended.context.ui.dialog.select = async (dialog) => void (options = dialog.options.map((option) => option.title));
  await pretended.run("quota-refresh");
  expect(options[0]).toBe("After every prompt (default)");
});

test("/quota-providers shows each source, changes the session's provider and refreshes the card", async () => {
  const app = createContext();
  app.server.providers = [
    { providerID: "claude-agent", scope: "a", source: "automatic", configured: false, hasAddress: true },
    { providerID: "office", scope: "b", source: "meridian", configured: true, hasAddress: true },
    { providerID: "team", scope: "c", source: "disabled", configured: false, hasAddress: true },
  ];
  app.server.limits = () => app.server.providers[0]?.source === "disabled" ? null : LIMITS;
  await start(app);
  const dialogs: unknown[] = [];
  const answers = ["claude-agent", "disabled"];
  app.context.ui.dialog.select = async (dialog) => {
    dialogs.push(dialog);
    return answers.shift();
  };
  await app.run("quota-providers");
  expect(dialogs).toMatchObject([
    { title: "Configure provider limits", options: [
      { title: "claude-agent", description: "Automatic" },
      { title: "office", description: "Meridian (set in options.meridian)" },
      { title: "team", description: "Disabled" },
    ] },
    { title: "Quota source for claude-agent", current: "automatic", options: [
      { title: "Automatic" }, { title: "Meridian" }, { title: "Disabled" },
    ] },
  ]);
  expect(app.server.choices).toEqual([
    ["/project", {}],
    ["/project", { change: { providerID: "claude-agent", scope: "a", source: "disabled" } }],
  ]);
  const footer = await draw(app, () => app.slots["sidebar.footer"]!({ sessionID: "main" }), FOOTER_WIDTH);
  expect(await footer.rows()).toEqual([]);
});

test("/quota and /quota-now distinguish a disabled provider from one without limits", async () => {
  const app = createContext();
  const rpc = app.context.client.rpc;
  app.context.client.rpc = (input) => ({ ...rpc(input), limits: async () => ({ state: null, disabled: true }) });
  await start(app);
  app.run("quota");
  await app.run("quota-now");
  expect(app.toasts.map(({ message }) => message)).toEqual(Array(2).fill("Limits are disabled for this provider. Change this in /quota-providers"));
});

test("/quota-providers offers Meridian only to a provider with an address of its own", async () => {
  const app = createContext();
  app.server.providers = [{ providerID: "claude-agent", scope: "a", source: "automatic", configured: false, hasAddress: false }];
  await start(app);
  let offered: string[] = [];
  const answers = ["claude-agent", undefined];
  app.context.ui.dialog.select = async (dialog) => {
    offered = dialog.options.map((option) => option.title);
    return answers.shift();
  };
  await app.run("quota-providers");
  expect(offered).toEqual(["Automatic", "Disabled"]);
});

test("/quota-providers of a session whose folder was deleted chooses for the window's folder", async () => {
  const app = createContext();
  app.addSession({ id: "main", location: { directory: "/deleted" } });
  app.setRoute({ type: "session", sessionID: "main" });
  app.server.providers = [{ providerID: "claude-agent", scope: "a", source: "automatic", configured: false, hasAddress: true }];
  const asked: unknown[] = [];
  const rpc = app.context.client.rpc;
  app.context.client.rpc = (input) => ({
    ...rpc(input),
    limits: async (_, options) => {
      if (options?.location) throw { _tag: "LocationNotFoundError" };
      return { state: app.server.providers[0]?.source === "disabled" ? null : LIMITS };
    },
    providers: async (change, options) => {
      asked.push(options?.location.directory);
      if (options?.location) throw { _tag: "LocationNotFoundError" };
      return rpc(input).providers(change);
    },
  });
  await start(app, null);
  const answers = ["claude-agent", "disabled"];
  app.context.ui.dialog.select = async () => answers.shift();
  await app.run("quota-providers");
  expect(asked).toEqual(["/deleted", undefined, undefined]);
  expect(app.server.providers[0]?.source).toBe("disabled");
  app.run("quota");
  expect(app.toasts.at(-1)?.message).not.toContain("77%");
});

test("/quota-providers on the home screen handles no providers, cancellation, file settings and save failures", async () => {
  const app = createContext();
  await start(app, null);
  await app.run("quota-providers");
  expect(app.toasts.pop()?.message).toContain("No providers");
  app.server.providers = [
    { providerID: "team", source: "automatic", scope: "t", configured: false, hasAddress: true },
    { providerID: "file", source: "meridian", scope: "f", configured: true, hasAddress: true },
  ];
  const answers = [undefined, "team", undefined, "file", "disabled", "team", "meridian"];
  app.context.ui.dialog.select = async () => {
    if (answers.length === 1) app.server.isBroken = true;
    return answers.shift();
  };
  await app.run("quota-providers");
  await app.run("quota-providers");
  await app.run("quota-providers");
  expect(app.server.choices).toEqual([
    ...Array(4).fill(["/opened-here", {}]),
    ["/opened-here", { change: { providerID: "file", scope: "f", source: "disabled" } }],
  ]);
  expect(app.toasts).toEqual([]);
  await app.run("quota-providers");
  expect(app.toasts.pop()?.message).toContain("couldn't be saved");
  await app.run("quota-providers");
  expect(app.toasts.pop()?.message).toContain("couldn't be loaded");
});

test("/quota-providers works without a folder and keeps a pending choice on its original project", async () => {
  const app = createContext();
  app.context.location = undefined as never;
  await start(app, null);
  await app.run("quota-providers");
  expect(app.server.choices).toEqual([[undefined, {}]]);
  app.server.choices.length = 0;
  app.server.providers = [{ providerID: "work", source: "automatic", scope: "a", configured: false, hasAddress: true }];
  app.addSession({ id: "one", location: { directory: "/one" } });
  app.addSession({ id: "two", location: { directory: "/two" } });
  app.setRoute({ type: "session", sessionID: "one" });
  const answers = ["work", "meridian"];
  app.context.ui.dialog.select = async () => {
    app.setRoute({ type: "session", sessionID: "two" });
    return answers.shift();
  };
  await app.run("quota-providers");
  expect(app.server.choices.map(([directory]) => directory)).toEqual(["/one", "/one"]);
});

test("a change in another window clears the old limits, even when their request is still in flight", async () => {
  const app = createContext();
  const first = Promise.withResolvers<{ state: QuotaState }>();
  const rpc = app.context.client.rpc;
  let calls = 0;
  app.context.client.rpc = (input) => ({
    ...rpc(input),
    limits: async () => ++calls === 1 ? first.promise : { state: null },
  });
  await start(app);
  app.emit("rpc.opencode-gauges.providers", { providerID: "other" });
  expect(calls).toBe(1);
  app.emit("rpc.opencode-gauges.providers", { providerID: "claude-agent" });
  expect(calls).toBe(2);
  first.resolve({ state: LIMITS });
  await Bun.sleep(5);
  app.run("quota");
  expect(app.toasts[0]?.message).not.toContain("77%");
});

test("/quota-tokens holds in every window", async () => {
  const pretended = createContext();
  await start(pretended);
  pretended.addSession({ id: "main", tokens: tokens(524_454) });
  const card = await draw(pretended, () => pretended.slots["sidebar.content"]!({ sessionID: "main" }));
  const input = async () => {
    await card.screen.renderOnce();
    return /input +(\S+)/.exec(card.screen.captureCharFrame())?.[1];
  };
  expect(await input()).toBe("524K");

  const choose = (value: unknown) => (pretended.context.ui.dialog.select = async () => value);
  choose(true);
  await pretended.run("quota-tokens");
  expect(pretended.server.settings).toEqual({ fullTokens: true });
  expect(await input()).toBe("524,454");
  // Another window changes it back.
  pretended.emit("rpc.opencode-gauges.settings", { fullTokens: false });
  expect(await input()).toBe("524K");
  // Closed without choosing.
  choose(undefined);
  await pretended.run("quota-tokens");
  expect(await input()).toBe("524K");

  expect(pretended.toasts).toEqual([]);
  pretended.server.isBroken = true;
  choose(true);
  await pretended.run("quota-tokens");
  expect(await input()).toBe("524K");
  expect(pretended.toasts).toHaveLength(1);
});

test("the session's details open in the middle of the screen", async () => {
  const pretended = createContext();
  const placed: object[] = [];
  pretended.context.ui.dialog.set = (options) => void placed.push(options);
  await start(pretended);
  pretended.addSession({ id: "main" });
  pretended.setRoute({ type: "session", sessionID: "main" });
  await pretended.run("quota-session");
  expect(pretended.dialogs).toHaveLength(1);
  expect(placed).toEqual([{ size: "large", centered: true }]);
});
