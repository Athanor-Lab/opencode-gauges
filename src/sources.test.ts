import { afterEach, expect, test } from "bun:test";
import { createLimits } from "./limits.js";
import { createLimitsReader } from "./reader.js";
import { createSettings } from "./settings.js";
import { createSources } from "./sources.js";
import { testSettings } from "../scripts/test-settings.js";

const realFetch = globalThis.fetch;
afterEach(() => void (globalThis.fetch = realFetch));

function setup() {
  const { store, file } = testSettings();
  const settings = { baseURL: "https://private.example.com/v1", apiKey: "private-key" };
  const data = [{ id: "work", settings }, { id: "constructor" }, { id: "office", settings }];
  const context = {
    options: { meridian: ["office"] },
    provider: {
      list: async () => ({ data }),
      get: async ({ providerID }: { providerID: string }) => {
        const found = data.find((item) => item.id === providerID);
        if (!found) throw new Error("Missing");
        return { data: found };
      },
    },
    integration: { connection: { active: async () => undefined, resolve: async () => undefined } },
  };
  return { context, settings, store, file, sources: createSources(context, store) };
}

test("lists the connected providers without their URLs or keys and rejects unknown changes", async () => {
  const { sources, store } = setup();
  await store.changeSources(() => [{ provider: "disconnected", source: "disabled" }]);
  const list = await sources.list();
  expect(list.map(({ providerID, source, configured }) => [providerID, source, configured])).toEqual([
    ["constructor", "automatic", false], ["office", "meridian", true], ["work", "automatic", false],
  ]);
  expect(JSON.stringify(list)).not.toContain("private");
  await expect(sources.save({ ...list[0]!, providerID: "unknown", source: "meridian" })).rejects.toThrow();
  await expect(sources.save({ ...list[0]!, source: "other" as never })).rejects.toThrow();
  expect(await store.sources()).toEqual([{ provider: "disconnected", source: "disabled" }]);
});

test("a choice holds in every folder, and only for the server it was made for", async () => {
  const { sources, context, settings, file, store } = setup();
  const work = (await sources.list())[2]!;
  const original = settings.baseURL;
  await sources.save({ ...work, source: "meridian" });
  settings.apiKey = "rotated";
  const other = createSources(context, createSettings(file));
  expect((await other.list())[2]?.source).toBe("meridian");
  expect(await Bun.file(file).text()).not.toMatch(/private|example\.com/);
  await expect(other.save({ ...work, source: "meridian" })).rejects.toThrow();
  settings.baseURL = "https://different.example.com/v1";
  expect((await sources.list())[2]?.source).toBe("automatic");
  await expect(sources.save({ ...work, source: "meridian" })).rejects.toThrow();
  await sources.save({ ...(await sources.list())[2]!, source: "disabled" });
  settings.baseURL = original;
  expect((await other.list())[2]?.source).toBe("meridian");
  expect(await store.sources()).toHaveLength(2);
  await other.save({ ...(await other.list())[2]!, source: "automatic" });
  settings.baseURL = "https://different.example.com/v1";
  expect((await sources.list())[2]?.source).toBe("disabled");
});

test("a stale picker can't undo a change in another window", async () => {
  const { sources, context, file } = setup();
  const work = (await sources.list())[2]!;
  await createSources(context, createSettings(file)).save({ ...work, source: "disabled" });
  await expect(sources.save({ ...work, source: "meridian" })).rejects.toThrow();
  expect((await sources.list())[2]?.source).toBe("disabled");

  const current = (await sources.list())[2]!;
  const changes = await Promise.allSettled([
    sources.save({ ...current, source: "automatic" }),
    sources.save({ ...current, source: "meridian" }),
  ]);
  expect(changes.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  expect((await sources.list())[2]?.source).toBe("automatic");
});

test("a choice overrides the Meridian option from 0.8.0 until the user chooses Meridian again", async () => {
  const { sources, store } = setup();
  const office = async () => (await sources.list())[1]!;
  expect(await office()).toMatchObject({ source: "meridian", configured: true });
  for (const source of ["disabled", "automatic"] as const) {
    await sources.save({ ...(await office()), source });
    expect(await office()).toMatchObject({ source, configured: false });
  }
  await sources.save({ ...(await office()), source: "meridian" });
  expect(await store.sources()).toEqual([]);
  expect(await office()).toMatchObject({ source: "meridian", configured: true });
});

test("Meridian is only for a provider with an address of its own, however it is written", async () => {
  const { sources, settings } = setup();
  const [alias, , work] = await sources.list();
  expect([alias!.hasAddress, work!.hasAddress]).toEqual([false, true]);
  await expect(sources.save({ ...alias!, source: "meridian" })).rejects.toThrow();
  await sources.save({ ...work!, source: "meridian" });
  settings.baseURL = "https://PRIVATE.example.com/v1/";
  expect((await sources.list())[2]?.source).toBe("meridian");
  settings.baseURL = "https://private.example.com/v2";
  expect((await sources.list())[2]?.source).toBe("automatic");
});

test("selecting a source changes the next read, even when two providers share a login", async () => {
  const { context, sources, store } = setup();
  let automatic = 0;
  const limits = createLimits({ file: null, fetchClaude: async () => {
    automatic++;
    return { ok: false, error: "no_credentials" };
  } });
  const read = createLimitsReader(context, limits, store);
  const sent: string[] = [];
  globalThis.fetch = (async (url: string) => {
    sent.push(url);
    return Response.json({ buckets: [{ type: "five_hour", utilization: 0.42 }] });
  }) as unknown as typeof fetch;
  const [alias, , work] = await sources.list();
  expect(sent).toEqual([]);
  await sources.save({ ...work!, source: "meridian" });
  expect((await read("claude-agent", 0, "work")).state).toMatchObject({ name: "Meridian", rows: [{ percent: 42 }] });
  expect((await read("claude-agent", 0, "constructor")).state?.name).toBe("Claude");
  await sources.save({ ...(await sources.list())[2]!, source: "disabled" });
  await sources.save({ ...alias!, source: "disabled" });
  expect(await read("claude-agent", 0, "work")).toEqual({ state: null, disabled: true });
  expect(await read("claude-agent", null, "work")).toEqual({ state: null, disabled: true });
  expect(await read("claude-agent", 0, "constructor")).toEqual({ state: null, disabled: true });
  expect(automatic).toBe(1);
  expect(sent).toEqual(["https://private.example.com/v1/usage/quota"]);
  await sources.save({ ...(await sources.list())[2]!, source: "automatic" });
  expect(await store.sources()).toHaveLength(1);
  expect((await read("claude-agent", 0, "work")).state?.name).toBe("Claude");
  expect(automatic).toBe(2);
});
