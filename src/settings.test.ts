import { afterEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettings } from "./settings.js";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true });
});
async function newFile(): Promise<string> {
  const folder = await mkdtemp(join(tmpdir(), "quota-settings-"));
  folders.push(folder);
  return join(folder, "state", "settings.json");
}

test("tokens are short until someone asks for all the digits, also after a restart", async () => {
  const file = await newFile();
  const settings = createSettings(file);
  expect(await settings.get()).toEqual({ fullTokens: false });
  expect(await settings.set({ fullTokens: true })).toEqual({ fullTokens: true });
  expect(await settings.get()).toEqual({ fullTokens: true });
  expect(await createSettings(file).get()).toEqual({ fullTokens: true });
});

test("a change holds in every folder, although OpenCode loads the plugin again for each one", async () => {
  const file = await newFile();
  const [one, other] = [createSettings(file), createSettings(file)];
  expect(await other.get()).toEqual({ fullTokens: false });
  await one.set({ fullTokens: true });
  expect(await other.get()).toEqual({ fullTokens: true });
});

test("a broken file counts as none", async () => {
  const file = await newFile();
  await createSettings(file).set({ fullTokens: true });
  for (const content of ["", "null", "{", '{"fullTokens":"yes"}']) {
    await writeFile(file, content);
    expect(await createSettings(file).get()).toEqual({ fullTokens: false });
  }
});

test("says when it can't save", async () => {
  const file = await newFile();
  await createSettings(file).set({ fullTokens: false });
  const blocked = createSettings(join(file, "below-a-file.json"));
  expect(blocked.set({ fullTokens: true })).rejects.toThrow();
  expect(await blocked.get()).toEqual({ fullTokens: false });
});

const ONE = { provider: "team", source: "meridian", address: "0123456789abcdef" } as const;

test("a change of the tokens keeps the choices, and a choice keeps the tokens", async () => {
  const file = await newFile();
  const settings = createSettings(file);
  await settings.changeSources(() => [ONE]);
  expect(await settings.set({ fullTokens: true })).toEqual({ fullTokens: true });
  expect(await createSettings(file).sources()).toEqual([ONE]);
  await settings.changeSources(() => []);
  expect(await createSettings(file).get()).toEqual({ fullTokens: true });
  expect(await settings.sources()).toEqual([]);
});

test("a broken choice is left out and the others stay", async () => {
  const file = await newFile();
  const settings = createSettings(file);
  await settings.set({ fullTokens: true });
  const bad = [null, { provider: 1 }, "x", { ...ONE, source: "other" }, { ...ONE, address: "https://example.com" }];
  await writeFile(file, JSON.stringify({ fullTokens: true, sources: [...bad, ONE] }));
  expect(await settings.sources()).toEqual([ONE]);
  expect(await settings.get()).toEqual({ fullTokens: true });
  await writeFile(file, '{"sources":{}}');
  expect(await settings.sources()).toEqual([]);
});

test("a Meridian entry without an address can't hide a valid Disabled choice", async () => {
  const file = await newFile();
  const settings = createSettings(file);
  await settings.set({ fullTokens: true });
  const disabled = { provider: "local", source: "disabled" } as const;
  await writeFile(file, JSON.stringify({ sources: [{ provider: "local", source: "meridian" }, disabled] }));
  expect(await settings.sources()).toEqual([disabled]);
});

test("changes made together all land, even with separate copies of the plugin", async () => {
  const file = await newFile();
  const settings = createSettings(file);
  await Promise.all([
    ...["one", "two", "three"].map((provider) => settings.changeSources((all) => [...all, { ...ONE, provider }])),
    createSettings(file).set({ fullTokens: true }),
  ]);
  expect(await settings.get()).toEqual({ fullTokens: true });
  expect((await settings.sources()).map((choice) => choice.provider)).toEqual(["one", "two", "three"]);
});

test("a writer that lost its turn can't publish or delete the next writer's partial file", async () => {
  const file = await newFile();
  const settings = createSettings(file);
  await settings.set({ fullTokens: false });
  const lock = `${file}.partial`;
  const replacement = join(lock, "next-writer");
  const other = JSON.stringify({ fullTokens: true, sources: [] });
  const interrupted = settings.changeSources(() => {
    // Simulate another server reclaiming an expired lock while the first is suspended.
    rmSync(lock, { recursive: true });
    mkdirSync(lock);
    writeFileSync(replacement, other);
    return [ONE];
  });
  await expect(interrupted).rejects.toThrow();
  expect(await Bun.file(replacement).text()).toBe(other);
  expect(await settings.get()).toEqual({ fullTokens: false });
});
