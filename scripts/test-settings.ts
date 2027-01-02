import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSettings } from "../src/settings.js";

/** Give each test its own settings file, also when the reader only reads it. */
export function testSettings() {
  const folder = mkdtempSync(join(tmpdir(), "gauges-"));
  onTestFinished(() => rmSync(folder, { recursive: true }));
  const file = join(folder, "settings.json");
  return { file, store: createSettings(file) };
}
