/**
 * The limits for another plugin's server part, which can use them also where this plugin isn't
 * loaded: `import { createLimitsReader } from "opencode-gauges/limits"`. Keep it compatible.
 */
import { createLimits, type Limits } from "./limits.js";
import { meridianProvider } from "./providers/meridian.js";
import type { Credential } from "./providers/types.js";
import type { LimitsOutput } from "./rpc.js";
import { createSettings, type SettingsStore } from "./settings.js";
import { configuredMeridian, sourceOf } from "./sources.js";

/** Other plugins can still supply just the saved connections. */
export interface Integrations {
  options?: Readonly<Record<string, unknown>>;
  provider?: {
    get(input: { providerID: string }): Promise<{ data: { settings?: unknown } }>;
  };
  integration: {
    connection: {
      active(id: string): Promise<unknown>;
      resolve(connection: never): Promise<unknown>;
    };
  };
}

/** One for every folder that the server has open, so that each limit is fetched once. */
let shared: Limits | undefined;

export interface LimitsReader {
  /** Answers like this plugin's `limits` method: null never fetches, and 0 always does. */
  (id: string, maxAgeMs: number | null, providerID?: string): Promise<LimitsOutput>;
  /** Takes the `native` data of a step of Claude Agent that ended, which can have limits for when they can't be read. */
  hear(sessionID: string, native: unknown): Promise<void>;
}

export function createLimitsReader(
  { integration: { connection }, options, provider }: Integrations,
  limits: Limits = (shared ??= createLimits()),
  settings: SettingsStore = createSettings(),
): LimitsReader {
  async function credentialOf(id: string): Promise<Credential | undefined> {
    const active = await connection.active(id);
    const value = active ? ((await connection.resolve(active as never)) as { type: string } | undefined) : undefined;
    return value && value.type !== "external" ? (value as Credential) : undefined;
  }
  const read = async (id: string, maxAgeMs: number | null, providerID = id): Promise<LimitsOutput> => {
    const saved = provider ? await settings.sources() : [];
    // The usual case needs no provider lookup. Use a single snapshot for the address and the key.
    const configured = configuredMeridian(options, providerID);
    const hasChoice = saved.some((entry) => entry.provider === providerID);
    const info = configured || hasChoice
      ? await provider?.get({ providerID }).catch(() => undefined)
      : undefined;
    // Without the provider's address we can't rule out Disabled. Don't try another source.
    if (hasChoice && !info?.data) return { state: null };
    const source = info?.data
      ? sourceOf({ id: providerID, settings: info.data.settings }, options, saved).source
      : configured ? "meridian" : "automatic";
    if (source === "disabled") return { state: null, disabled: true };
    if (source === "meridian") {
      // Only the key configured alongside this URL belongs to this proxy.
      const proxy = info?.data ? meridianProvider(info.data.settings) : "meridian_provider";
      if (typeof proxy === "string") {
        return { state: { name: "Meridian", rows: [], plan: null, fetchedAtMs: null, error: proxy, hasLimits: true } };
      }
      return { state: await limits.get(providerID, maxAgeMs, credentialOf, proxy) };
    }
    return { state: await limits.get(id, maxAgeMs, credentialOf) };
  };
  return Object.assign(read, { hear: limits.hear });
}
