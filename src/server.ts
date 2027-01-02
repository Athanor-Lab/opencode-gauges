import { Plugin } from "@opencode/plugin";
import { loadPrices } from "./pricing.js";
import { createLimitsReader } from "./reader.js";
import { createListener } from "./replies.js";
import { Quotas, type LimitsInput, type ProvidersInput, type SettingsInput } from "./rpc.js";
import { createSettings } from "./settings.js";
import { createSources } from "./sources.js";

// Shared by every folder the server has open.
const settings = createSettings();

/** Runs in the server, where OpenCode can hand out the credentials it saved. */
export default Plugin.define({
  id: "opencode-gauges",
  async setup(context) {
    const sources = createSources(context, settings);
    const readLimits = createLimitsReader(context, undefined, settings);

    const { events } = await context.rpc.register(Quotas, {
      limits: async (input) => {
        const { id, maxAgeMs, providerID } = input as LimitsInput;
        return { ...(await readLimits(id, maxAgeMs, providerID)) };
      },
      settings: async (input) => {
        const { fullTokens } = input as SettingsInput;
        const known = await settings.get();
        if (fullTokens === undefined || fullTokens === known.fullTokens) return { ...known };
        const changed = await settings.set({ fullTokens });
        await events.emit("settings", { ...changed });
        return { ...changed };
      },
      providers: async (input) => {
        const { change } = input as ProvidersInput;
        if (change) {
          await sources.save(change);
          await events.emit("providers", { providerID: change.providerID });
        }
        return { providers: await sources.list() };
      },
      prices: async () => ({ prices: Object.fromEntries(await loadPrices()) }),
    });

    const listen = createListener();
    const listening = new AbortController();
    void (async () => {
      for await (const event of context.event.subscribe({ signal: listening.signal })) {
        const heard = listen(event);
        if (heard) void readLimits.hear(heard.sessionID, heard.native).catch(() => {});
      }
    })().catch(() => {});
    return () => listening.abort();
  },
});
