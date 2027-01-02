import { Rpc } from "@opencode/plugin/rpc";
import type { Totals } from "./session.js";
import { PITSTOP_ID } from "./pause.js";
import { RPC_ID, SOURCES, type ProviderChange, type ProviderChoice, type QuotaState, type Settings } from "./types.js";

const SETTINGS = {
  type: "object",
  properties: { fullTokens: { type: "boolean" } },
  required: ["fullTokens"],
} as const;

/** What the sidebar asks the server. Keys never leave the server: only names, percentages and amounts do. */
export const Quotas = Rpc.define({
  id: RPC_ID,
  methods: {
    limits: {
      input: {
        type: "object",
        properties: {
          /** The integration that signs in to the provider. */
          id: { type: "string" },
          /** The configured provider, when it differs from its integration. */
          providerID: { type: "string" },
          /** Fetches again when the known limits are older. Null never fetches. */
          maxAgeMs: { type: ["number", "null"] },
        },
        required: ["id", "maxAgeMs"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { state: { type: ["object", "null"] }, disabled: { type: "boolean" } },
        required: ["state"],
      },
    },
    /** Reads the settings that hold in every window, after changing the given ones. */
    settings: {
      input: { type: "object", properties: SETTINGS.properties, additionalProperties: false },
      output: SETTINGS,
    },
    providers: {
      input: {
        type: "object",
        properties: {
          change: {
            type: "object",
            properties: {
              providerID: { type: "string" },
              scope: { type: "string" },
              source: { type: "string", enum: SOURCES.map(({ value }) => value) },
            },
            required: ["providerID", "scope", "source"],
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
      output: { type: "object", properties: { providers: { type: "array", items: { type: "object" } } }, required: ["providers"] },
    },
    /** The list prices of ~/.claude/pricing.tsv, for windows that can't read files. */
    prices: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", properties: { prices: { type: "object" } }, required: ["prices"] },
    },
  },
  events: {
    settings: { schema: SETTINGS },
    providers: {
      schema: {
        type: "object",
        properties: { providerID: { type: "string" } },
        required: ["providerID"],
      },
    },
  },
});

export interface ProvidersInput {
  change?: ProviderChange;
}

export interface ProvidersOutput {
  providers: ProviderChoice[];
}

/** Nothing changes when it is empty. */
export type SettingsInput = Partial<Settings>;

export interface LimitsInput {
  id: string;
  providerID?: string;
  maxAgeMs: number | null;
}

export interface LimitsOutput {
  state: QuotaState | null;
  disabled?: boolean;
}

export interface PricesOutput {
  /** Dollars per token, by model. */
  prices: Record<string, Totals>;
}

/** The part of opencode-pitstop that is used here. Who doesn't have it gets an error, and no pauses. */
export const PitStop = Rpc.define({
  id: PITSTOP_ID,
  methods: { status: { input: { type: "object", properties: {}, additionalProperties: false }, output: { type: "object" } } },
  events: {},
});
