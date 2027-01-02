import { createHash } from "node:crypto";
import { object, text } from "./providers/helpers.js";
import type { SettingsStore } from "./settings.js";
import { SOURCES, type ProviderChange, type ProviderChoice, type SavedSource } from "./types.js";

interface Provider {
  id: string;
  settings?: unknown;
}

interface Context {
  options?: Readonly<Record<string, unknown>>;
  provider: { list(): Promise<{ data: Provider[] }> };
}

export function configuredMeridian(options: Context["options"], providerID: string): boolean {
  const ids = options?.["meridian"];
  return Array.isArray(ids) && ids.includes(providerID);
}

const digest = (value: string) => createHash("sha256").update(value).digest("hex");

/** Two projects can give the same provider ID to different servers. Keep the URL itself out of settings.json. */
function addressOf({ settings }: Provider): string | undefined {
  const base = text(object(settings)["baseURL"]);
  if (!base) return;
  const url = URL.canParse(base) ? new URL(base) : undefined;
  if (url) url.pathname = url.pathname.replace(/\/+$/, "");
  return digest(url?.href ?? base).slice(0, 16);
}

/** The user's choice wins over the option from 0.8.0. Automatic never probes a server. */
export function sourceOf(item: Provider, options: Context["options"], saved: readonly SavedSource[]): ProviderChoice {
  const address = addressOf(item);
  const choice = saved.find((entry) => entry.provider === item.id && entry.address === address);
  const configured = !choice && configuredMeridian(options, item.id);
  const source = choice?.source ?? (configured ? "meridian" : "automatic");
  return {
    providerID: item.id,
    source,
    configured,
    hasAddress: !!address,
    scope: digest(JSON.stringify([item.id, address, source])),
  };
}

export function createSources({ provider, options }: Context, store: Pick<SettingsStore, "sources" | "changeSources">) {
  async function list(): Promise<ProviderChoice[]> {
    const [{ data }, saved] = await Promise.all([provider.list(), store.sources()]);
    return data.toSorted((a, b) => a.id.localeCompare(b.id)).map((item) => sourceOf(item, options, saved));
  }

  async function save({ providerID, scope, source }: ProviderChange) {
    const item = (await provider.list()).data.find(({ id }) => id === providerID);
    if (!item || !SOURCES.some((option) => option.value === source)) throw new Error("Unknown provider or quota source");
    const address = addressOf(item);
    // Check the previous choice while writing: two windows may have opened the same list.
    await store.changeSources((saved) => {
      if (sourceOf(item, options, saved).scope !== scope || (source === "meridian" && !address)) {
        throw new Error("Cannot change this provider's quota source");
      }
      const others = saved.filter((entry) => entry.provider !== providerID || entry.address !== address);
      const original = configuredMeridian(options, providerID) ? "meridian" : "automatic";
      if (source !== original) others.push({ provider: providerID, address, source });
      return others;
    });
  }

  return { list, save };
}
