import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { list, object } from "./providers/helpers.js";
import { DEFAULT_SETTINGS, SOURCES, type SavedSource, type Settings } from "./types.js";

const SETTINGS_FILE = join(homedir(), ".local", "state", "opencode-gauges", "settings.json");

interface Saved extends Settings {
  sources: SavedSource[];
}

function choices(value: unknown): SavedSource[] {
  const result: SavedSource[] = [];
  for (const { provider, address, source } of list(value)) {
    const option = SOURCES.find((item) => item.value === source);
    if (!option || typeof provider !== "string" || !provider) continue;
    if (address !== undefined && (typeof address !== "string" || !/^[a-f0-9]{16}$/.test(address))) continue;
    if (source === "meridian" && !address) continue;
    result.push({ provider, address, source: option.value });
  }
  return result;
}

/** Two OpenCode servers can share this file. Take turns before reading what the other saved. */
async function begin(lock: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      await mkdir(lock, { mode: 0o700 });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt >= 100) throw error;
      const expired = async (path: string) => {
        const info = await stat(path).catch(() => undefined);
        return info && Date.now() - info.mtimeMs > 30_000;
      };
      if (await expired(lock)) {
        // An interrupted write leaves a directory with at most its own file. Never remove a new writer's file.
        for (const name of await readdir(lock).catch(() => [])) {
          const path = join(lock, name);
          if (/^[a-f0-9-]{36}$/.test(name) && await expired(path)) await rm(path, { force: true });
        }
        await rmdir(lock).catch(() => {});
      }
      await wait(10);
    }
  }
}

/** The settings that hold in every window, also in the desktop app. */
export function createSettings(file = SETTINGS_FILE) {
  /** Read every time: OpenCode loads the plugin again for each folder, so a copy in memory gets old. */
  async function read(writing = false): Promise<Saved> {
    try {
      const saved = object(JSON.parse(await readFile(file, "utf-8")));
      return { fullTokens: saved.fullTokens === true, sources: choices(saved.sources) };
    } catch (error) {
      if (writing && !(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { ...DEFAULT_SETTINGS, sources: [] };
    }
  }

  async function save(change: (saved: Saved) => void) {
    const lock = `${file}.partial`;
    const name = randomUUID();
    const partial = join(lock, name);
    await mkdir(dirname(file), { recursive: true });
    await begin(lock);
    try {
      const handle = await open(partial, "wx", 0o600);
      try {
        // A writer suspended between mkdir and open can wake up in a replacement directory.
        const owners = await readdir(lock);
        if (owners.length !== 1 || owners[0] !== name) throw new Error("Another server is saving settings");
        const saved = await read(true);
        change(saved);
        await handle.writeFile(JSON.stringify(saved));
      } finally {
        await handle.close();
      }
      // If our turn expired, this name is gone and the save fails visibly.
      await rename(partial, file);
    } catch (error) {
      await rm(partial, { force: true });
      throw error;
    } finally {
      await rmdir(lock).catch(() => {});
    }
  }

  // Keep the order of changes made through this server, even if a save fails.
  let writing = Promise.resolve();
  function write(change: (saved: Saved) => void) {
    const result = writing.then(() => save(change));
    writing = result.catch(() => {});
    return result;
  }

  // Only the token setting goes to the windows through the settings method and event.
  return {
    async get(): Promise<Settings> {
      return { fullTokens: (await read()).fullTokens };
    },
    async set({ fullTokens }: Settings): Promise<Settings> {
      await write((saved) => { saved.fullTokens = fullTokens; });
      return { fullTokens };
    },
    async sources() {
      return (await read()).sources;
    },
    changeSources(update: (saved: SavedSource[]) => SavedSource[]) {
      return write((saved) => { saved.sources = update(saved.sources); });
    },
  };
}

export type SettingsStore = ReturnType<typeof createSettings>;
