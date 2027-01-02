/**
 * Runs the plugin in a real OpenCode, with a Meridian that only exists here. No account and no network:
 *
 *   bun run test:live            the `opencode` on the PATH
 *   OPENCODE_BIN=… bun run test:live
 */
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { LimitsOutput, ProvidersOutput } from "../src/rpc.js";
import { RPC_ID, type QuotaSource, type Settings } from "../src/types.js";

const ROOT = resolve(import.meta.dir, "..");
const OPENCODE = process.env["OPENCODE_BIN"] ?? "opencode";
const START_MS = 60_000;
const KEY = "key-of-the-proxy";

const folder = await mkdtemp(join(tmpdir(), "gauges-live-"));
const project = join(folder, "project");
const other = join(folder, "other");
const password = crypto.randomUUID();

/** Every request that reaches a provider. */
const requests: string[] = [];
const proxy = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request) {
    const { pathname } = new URL(request.url);
    requests.push(`${request.method} ${pathname} ${request.headers.get("authorization")}`);
    if (pathname !== "/v1/usage/quota") return new Response("{}", { status: 404 });
    return Response.json({ buckets: [{ type: "five_hour", utilization: 0.42, resetsAt: Date.now() + 7_200_000 }] });
  },
});

await mkdir(join(folder, "config", "opencode"), { recursive: true });
await Promise.all([project, other].map((path) => mkdir(path)));
const settings = { baseURL: `http://127.0.0.1:${proxy.port}/v1`, apiKey: KEY };
const models = { one: { name: "One", limit: { context: 200_000, output: 8_000 } } };
await writeFile(
  join(folder, "config", "opencode", "opencode.json"),
  JSON.stringify({
    plugins: [ROOT],
    model: "team-proxy/one",
    providers: { "team-proxy": { name: "Team proxy", package: "@opencode/ai/providers/anthropic", settings, models } },
  }),
);

const env: Record<string, string | undefined> = {
  ...process.env,
  ...Object.fromEntries(["CONFIG", "DATA", "STATE", "CACHE"].map((name) => [`XDG_${name}_HOME`, join(folder, name.toLowerCase())])),
  // The plugin keeps its files in the home, which has another name on Windows.
  HOME: folder,
  USERPROFILE: folder,
  OPENCODE_PASSWORD: password,
};
delete env["OPENCODE_SESSION_ID"];

const probe = Bun.serve({ port: 0, fetch: () => new Response() });
const port = probe.port;
await probe.stop(true);
const launch = () => Bun.spawn([OPENCODE, "serve", "--port", String(port)], { cwd: project, env, stdout: "ignore", stderr: "pipe" });
let opencode = launch();

async function ask<T>(method: string, input: object = {}, directory = project): Promise<T> {
  const url = `http://127.0.0.1:${port}/api/rpc/${RPC_ID}/${method}?location%5Bdirectory%5D=${encodeURIComponent(directory)}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { authorization: `Basic ${btoa(`opencode:${password}`)}`, "content-type": "application/json" },
    body: JSON.stringify({ input }),
  });
  const answer = (await response.json()) as { output?: T };
  if (!answer.output) throw new Error(`${method}: HTTP ${response.status} ${JSON.stringify(answer)}`);
  return answer.output;
}

/** The plugin starts a little after the folder is opened, and OpenCode can still be reading the providers by then. */
async function ready(directory = project): Promise<void> {
  const endMs = Date.now() + START_MS;
  for (let last: unknown; ; await Bun.sleep(250)) {
    try {
      return void (await providerOf(directory));
    } catch (error) {
      last = error;
    }
    if (Date.now() > endMs) throw new Error(`The plugin doesn't answer: ${last}`);
  }
}

const providerOf = async (directory = project) => {
  const { providers } = await ask<ProvidersOutput>("providers", {}, directory);
  const found = providers.find(({ providerID }) => providerID === "team-proxy");
  if (!found) throw new Error(`The provider isn't in the list: ${JSON.stringify(providers)}`);
  return found;
};
async function choose(source: QuotaSource): Promise<void> {
  const { providerID, scope } = await providerOf();
  await ask("providers", { change: { providerID, scope, source } });
}
const limits = (maxAgeMs: number | null = 0) => ask<LimitsOutput>("limits", { id: "team-proxy", maxAgeMs });

function check(what: string, isTrue: boolean, found?: unknown): void {
  if (!isTrue) throw new Error(`${what}: ${JSON.stringify(found)}`);
  console.log(`ok   ${what}`);
}

async function filesIn(path: string): Promise<string> {
  const files = await readdir(path, { recursive: true, withFileTypes: true }).catch(() => []);
  return (await Promise.all(files.filter((file) => file.isFile()).map((file) => readFile(join(file.parentPath, file.name), "utf-8")))).join("\n");
}

let code = 0;
try {
  await ready();
  const first = await providerOf();
  check("the plugin lists the connected provider", first.source === "automatic" && first.hasAddress, first);
  await limits();
  check("a server is never asked before the user chooses it", requests.length === 0, requests);

  await choose("meridian");
  const { state } = await limits();
  check("the limits of a proxy are read", state?.rows[0]?.percent === 42 && state.error === null, state);
  check("with its own key, and only one question", requests.join() === `GET /v1/usage/quota Bearer ${KEY}`, requests);

  await ready(other);
  check("the choice holds in another folder", (await providerOf(other)).source === "meridian");
  await ask<Settings>("settings", { fullTokens: true });
  check("another setting doesn't lose it", (await providerOf()).source === "meridian");
  const saved = `${await filesIn(join(folder, ".local"))}\n${await filesIn(join(folder, ".cache", "opencode-gauges"))}`;
  check("neither the key nor the address is saved", saved.includes("team-proxy") && !saved.includes(KEY) && !saved.includes("127.0.0.1"), saved.slice(0, 500));

  opencode.kill();
  await opencode.exited;
  opencode = launch();
  await ready();
  check("the choice survives a restart", (await providerOf()).source === "meridian");

  const before = requests.length;
  await choose("disabled");
  const off = await limits();
  check("a provider that is turned off is left alone", off.state === null && off.disabled === true && requests.length === before, { off, requests });
} catch (error) {
  code = 1;
  console.error(`FAIL ${error instanceof Error ? error.message : error}`);
} finally {
  opencode.kill();
  await opencode.exited;
  if (code) console.error((await new Response(opencode.stderr).text()).slice(-4_000));
  await proxy.stop(true);
  // Windows lets go of the files a little later.
  await rm(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
}
process.exit(code);
