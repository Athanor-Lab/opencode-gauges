/** @jsxImportSource @opentui/solid */
import { Plugin } from "@opencode/plugin/tui";
import { createEffect, createMemo, createSignal, on, Show } from "solid-js";
import { ActivityCard } from "./activity-card.js";
import { createActivityTracker, createReplyWatcher } from "./activity.js";
import { PlanCard, SessionCard } from "./cards.js";
import { planTitle, renderPanel } from "./format.js";
import { createEarlierReader } from "./models-reader.js";
import { askPauses, PAUSES_RETRY_S, PITSTOP_EVENT, readPauses, type Pause } from "./pause.js";
import { PitStop, Quotas, type LimitsOutput, type ProvidersInput, type ProvidersOutput, type SettingsInput } from "./rpc.js";
import { loadPrices } from "./pricing.js";
import { SessionDialog } from "./session-dialog.js";
import { isFolderGone, quotaTarget, sourcesFor, type Prices, type QuotaTarget } from "./session.js";
import { PROVIDERS_EVENT, SETTINGS_EVENT, SOURCES, type ProviderEvent, type QuotaState, type Settings } from "./types.js";

const TICK_MS = 5_000;
const STARTUP_MAX_AGE_MS = 5 * 60_000;
const REPLY_MIN_AGE_MS = 15_000;
/** Failed questions in a row before saying that the server part is missing. */
const PATIENCE = 3;

const EMPTY: QuotaState = { name: "Limits", rows: [], plan: null, fetchedAtMs: null, error: null };

const REFRESH_OPTIONS = [
  { title: "After every prompt (default)", value: 0 },
  { title: "Every 30 seconds", value: 30 },
  { title: "Every 60 seconds", value: 60 },
  { title: "Every 90 seconds", value: 90 },
  { title: "Every 2 minutes", value: 120 },
  { title: "Every 5 minutes", value: 300 },
];

const TOKEN_OPTIONS = [
  { title: "524K (default)", value: false },
  { title: "524,454", value: true },
];

export default Plugin.define({
  id: "opencode-gauges",
  setup(context) {
    // 0 seconds means "after every prompt".
    const [settings, updateSettings] = context.storage.store("settings", {
      initial: { refreshSeconds: 0 },
    });
    // By folder and provider. A null state means there are no limits to show.
    const [states, setStates] = createSignal<Record<string, LimitsOutput>>({});
    // Keep the identity until a source changes, so an old answer can't bring the card back.
    const sources = new Map<string, ProviderEvent>();
    const [now, setNow] = createSignal(Date.now());
    // Null until the server part tells it.
    const [pauses, setPauses] = createSignal<readonly Pause[]>([]);
    const [fullTokens, setFullTokens] = createSignal<boolean | null>(null);
    const [prices, setPrices] = createSignal<Prices>(new Map());
    const { session: sessions } = context.data;
    const quotas = context.client.rpc(Quotas);

    function providerOf(sessionID: string): QuotaTarget | undefined {
      const session = sessions.get(sessionID);
      if (!session?.model) return;
      const { location, model: { providerID } } = session;
      const { provider } = context.data.location;
      const providers = provider.list(location) ?? provider.list(context.location);
      return quotaTarget(location.directory, providerID, providers?.find((provider) => provider.id === providerID)?.integrationID);
    }
    const current = createMemo<QuotaTarget | undefined>(() => {
      const route = context.ui.router.current();
      return route.type === "session" ? providerOf(route.sessionID) : undefined;
    }, undefined, { equals: (a, b) => a?.key === b?.key });
    const stateOf = (target: QuotaTarget | undefined) => target && states()[target.key]?.state;

    let failures = 0;
    /** Null only looks at what is already known, also from other windows. */
    async function update(target: QuotaTarget | undefined, maxAgeMs: number | null) {
      if (!target) return;
      const { key, directory, ids } = target;
      const source = sources.get(key) ?? { providerID: target.providerID };
      sources.set(key, source);
      const input = { ...ids, maxAgeMs };
      try {
        const output = (await quotas.limits(input, { location: { directory } }).catch((error: unknown) => {
          // The window's folder is still there.
          if (isFolderGone(error)) return quotas.limits(input);
          throw error;
        })) as unknown as LimitsOutput;
        if (sources.get(key) !== source) return;
        failures = 0;
        setStates((all) => ({ ...all, [key]: output }));
      } catch {
        if (sources.get(key) !== source) return;
        // The server part starts a little after the sidebar.
        if (++failures < PATIENCE) return;
        setStates((all) => ({ ...all, [key]: { state: { ...(all[key]?.state ?? EMPTY), error: "no_server" } } }));
      }
      setNow(Date.now());
    }

    function sourceChanged(change: ProviderEvent) {
      const target = current();
      for (const [key, source] of sources) {
        if (change.providerID !== source.providerID) continue;
        sources.delete(key);
        setStates((all) => {
          const next = { ...all };
          delete next[key];
          return next;
        });
      }
      if (target?.providerID === change.providerID) return update(target, STARTUP_MAX_AGE_MS);
    }

    async function chooseProvider() {
      const route = context.ui.router.current();
      const session = route.type === "session" ? sessions.get(route.sessionID) : undefined;
      const directory = session?.location.directory ?? context.location?.directory;
      let location = directory ? { location: { directory } } : undefined;
      const ask = (input: ProvidersInput) =>
        (location ? quotas.providers(input, location) : quotas.providers(input)) as Promise<ProvidersOutput>;
      const answer = await ask({})
        .catch((error: unknown) => {
          if (!location || !isFolderGone(error)) throw error;
          // The window's folder is still there, and the limits come from it too.
          location = undefined;
          return ask({});
        })
        .catch(() => null);
      if (!answer) return context.ui.toast.show({ message: "The providers couldn't be loaded", variant: "warning" });
      if (!answer.providers.length) return context.ui.toast.show({ message: "No providers connected", variant: "info" });

      const labelOf = (source: string) => SOURCES.find((item) => item.value === source)?.label;
      const providerID = await context.ui.dialog.select({
        title: "Configure provider limits",
        current: session?.model?.providerID,
        options: answer.providers.map(({ providerID, source, configured }) => ({
          title: providerID,
          value: providerID,
          description: configured ? "Meridian (set in options.meridian)" : labelOf(source),
        })),
      });
      const choice = answer.providers.find((item) => item.providerID === providerID);
      if (!choice || providerID === undefined) return;
      const source = await context.ui.dialog.select({
        title: `Quota source for ${providerID}`,
        current: choice.source,
        options: sourcesFor(choice).map(({ label, value }) => ({ title: label, value })),
      });
      if (!source || source === choice.source) return;
      const target = current();
      const before = target && sources.get(target.key);
      try {
        await ask({ change: { providerID, source, scope: choice.scope } });
      } catch {
        return context.ui.toast.show({ message: "The quota source couldn't be saved", variant: "warning" });
      }
      // The event may already have reached this window.
      if (!target || sources.get(target.key) === before) await sourceChanged({ providerID });
    }

    /** Reads the settings, after changing the given ones. They hold in every window. */
    async function syncSettings(change: SettingsInput = {}): Promise<boolean> {
      try {
        setFullTokens(((await quotas.settings(change)) as Settings).fullTokens);
        return true;
      } catch {
        return false;
      }
    }

    function tick() {
      // The server part starts a little after the sidebar.
      if (fullTokens() === null) void syncSettings();
      const target = current();
      if (settings.refreshSeconds > 0) return update(target, settings.refreshSeconds * 1000);
      const known = stateOf(target);
      const isSettled = known === null || Boolean(known?.fetchedAtMs);
      return update(target, isSettled ? null : STARTUP_MAX_AGE_MS);
    }

    void loadPrices().then(setPrices);
    const pitstop = context.client.rpc(PitStop);
    let nextPauses: Timer | undefined;
    void askPauses(
      () => pitstop.status({}),
      (status) => setPauses(readPauses(status)),
      (run) => (nextPauses = setTimeout(run, PAUSES_RETRY_S * 1_000)),
    );
    void syncSettings();
    // Also when the session changes to a model of another provider.
    createEffect(on(current, (target) => void update(target, STARTUP_MAX_AGE_MS)));
    const timer = setInterval(() => void tick(), TICK_MS);
    const tracker = createActivityTracker();
    const endsReply = createReplyWatcher(
      (id) => sessions.get(id),
      (id) => sessions.message.list(id).findLast((message) => message.type === "user")?.id,
    );
    const unsubscribe = context.data.listen(({ details }) => {
      tracker.handle(details, Date.now());
      if (details.type === PITSTOP_EVENT) setPauses(readPauses(details.data));
      if (details.type === SETTINGS_EVENT) setFullTokens((details.data as Settings).fullTokens);
      if (details.type === PROVIDERS_EVENT) void sourceChanged(details.data as ProviderEvent);
      if (settings.refreshSeconds === 0 && endsReply(details)) {
        void update(providerOf((details.data as { sessionID: string }).sessionID), REPLY_MIN_AGE_MS);
      }
    });

    // Reads a long session once, for the card and for the details.
    const earlierOf = createEarlierReader(context.client.message);
    function showDetails(sessionID: string): void {
      context.ui.dialog.show(() => (
        <SessionDialog
          sessionID={sessionID}
          prices={prices()}
          fullTokens={fullTokens() === true}
          earlierOf={earlierOf}
          limits={stateOf(providerOf(sessionID))}
          now={now()}
        />
      ));
      context.ui.dialog.set({ size: "large", centered: true });
    }

    context.ui.slot({
      append: "sidebar.content",
      render: (input) => (
        <box flexDirection="column">
          <SessionCard
            sessionID={input.sessionID}
            prices={prices()}
            fullTokens={fullTokens() === true}
            earlierOf={earlierOf}
            onOpen={() => showDetails(input.sessionID)}
          />
          <ActivityCard sessionID={input.sessionID} tracker={tracker} fullTokens={fullTokens() === true} pauses={pauses()} />
        </box>
      ),
    });
    context.ui.slot({
      prepend: "sidebar.footer",
      render: (input) => (
        <Show when={stateOf(providerOf(input.sessionID))}>
          {(state) => <PlanCard state={state()} now={now()} />}
        </Show>
      ),
    });

    function whyNoLimits(output: LimitsOutput | undefined): string {
      if (context.ui.router.current().type !== "session") return "Open a session to see its limits";
      if (output?.disabled) return "Limits are disabled for this provider. Change this in /quota-providers";
      if (output?.state === null) return "This provider doesn't tell its limits";
      return "The limits are on their way, try again in a moment";
    }

    function showPanel(title: string | null, duration: number) {
      const target = current();
      const output = target && states()[target.key];
      const state = output?.state;
      if (!state) return context.ui.toast.show({ message: whyNoLimits(output), variant: "info" });
      context.ui.toast.show({
        title: title ?? planTitle(state, Date.now()).name,
        message: renderPanel(state, Date.now()),
        variant: state.error ? "warning" : "info",
        duration,
      });
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "quota.show",
          title: "Limits: show limits",
          group: "Limits",
          palette: true,
          slash: { name: "quota" },
          run: () => showPanel(null, 8000),
        },
        {
          id: "quota.now",
          title: "Limits: refresh now",
          group: "Limits",
          palette: true,
          slash: { name: "quota-now" },
          run: async () => {
            const target = current();
            await update(target, 0);
            if (current() === target) showPanel(stateOf(target)?.error ? "Refresh failed" : "Limits refreshed", 5000);
          },
        },
        {
          id: "quota.session",
          title: "Limits: show the session's details",
          group: "Limits",
          palette: true,
          slash: { name: "quota-session" },
          run: () => {
            const route = context.ui.router.current();
            if (route.type === "session") return showDetails(route.sessionID);
            context.ui.toast.show({ message: "Open a session to see its details", variant: "info" });
          },
        },
        {
          id: "quota.refresh",
          title: "Limits: set refresh interval",
          group: "Limits",
          palette: true,
          slash: { name: "quota-refresh" },
          run: async () => {
            const seconds = await context.ui.dialog.select({
              title: "Refresh the limits",
              current: settings.refreshSeconds,
              options: REFRESH_OPTIONS,
            });
            if (seconds === undefined) return;
            await updateSettings((draft) => {
              draft.refreshSeconds = seconds;
            });
            void tick();
          },
        },
        {
          id: "quota.tokens",
          title: "Limits: short or full token numbers",
          group: "Limits",
          palette: true,
          slash: { name: "quota-tokens" },
          run: async () => {
            const isFull = await context.ui.dialog.select({
              title: "Write tokens as",
              current: fullTokens() === true,
              options: TOKEN_OPTIONS,
            });
            if (isFull === undefined || (await syncSettings({ fullTokens: isFull }))) return;
            context.ui.toast.show({ message: "The setting couldn't be saved", variant: "warning" });
          },
        },
        {
          id: "quota.providers",
          title: "Limits: configure providers",
          group: "Limits",
          palette: true,
          slash: { name: "quota-providers" },
          run: chooseProvider,
        },
      ],
    }));

    return () => {
      clearInterval(timer);
      clearTimeout(nextPauses);
      unsubscribe();
    };
  },
});
