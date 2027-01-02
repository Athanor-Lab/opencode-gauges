import type { ProvidersOutput } from "../rpc.js";
import { isFolderGone, sourcesFor } from "../session.js";
import { RPC_ID, SOURCES, type ProviderChange, type ProviderChoice, type ProviderEvent } from "../types.js";
import type { ScriptSignal, Services, Task, Ui, UiNode } from "./host.js";

interface Page {
  directory?: string;
  server?: string;
  providers?: ProviderChoice[];
  isSaving: boolean;
  /** Something changed elsewhere: the next drawing asks again. */
  isOld: boolean;
  error?: "load" | "save";
}

/** Ask for the provider list only when the page is drawn. A new project retires its old controls. */
export function createProviderSettings(
  ui: Ui, server: Services["Server"], task: Task, changed: ScriptSignal, onSave: (event: ProviderEvent) => void,
) {
  let page: Page | undefined;

  async function load(current: Page, change?: ProviderChange, refresh = false) {
    // A control of a page that is about to be drawn again doesn't count any more.
    if (current !== page || (change && current.isOld)) return;
    if (change) current.isSaving = true;
    if (!refresh || current.error === "load") current.error = undefined;
    changed.Fire();
    const ask = (directory?: string) =>
      server.RpcAsync(RPC_ID, "providers", change ? { change } : {}, { directory, server: current.server }).catch(() => null);
    let result = await ask(current.directory);
    // Like the card, use the window's providers for a session whose folder was deleted.
    if (current.directory && result && !result.ok && isFolderGone(result.json)) result = await ask();
    if (current !== page) return;
    if (change) current.isSaving = false;
    const output = result?.ok && (result.json as { output?: ProvidersOutput } | undefined)?.output;
    if (output) {
      current.providers = output.providers;
      if (change) onSave({ providerID: change.providerID });
    } else {
      current.error = change ? "save" : "load";
    }
    changed.Fire();
  }

  function render(directory?: string, target?: string) {
    if (!page || page.directory !== directory || page.server !== target || (page.isOld && !page.isSaving)) {
      // Wait for a pending save before refreshing the same project, and keep any error visible.
      const previous = page && page.directory === directory && page.server === target ? page : undefined;
      const current: Page = {
        directory, server: target, providers: previous?.providers, isSaving: false, isOld: false,
        error: previous?.error,
      };
      page = current;
      task.defer(() => void load(current, undefined, true));
    }
    const current = page;
    const children: UiNode[] = [];
    if (current.error) {
      children.push(ui.row({ gap: 8 }, [
        ui.text(current.error === "save" ? "The quota source couldn't be saved" : "The providers couldn't be loaded"),
        ui.button({ text: "Reload", onPress: () => void load(current) }),
      ]));
    }
    if (!current.providers) {
      if (!current.error) children.push(ui.loader({}));
    } else if (!current.providers.length) {
      children.push(ui.text("No providers connected"));
    } else {
      const rows = current.providers.map((choice) => {
        const { providerID, source, scope, configured } = choice;
        return ui.settingsRow({
          id: `gauges-source-${providerID}`,
          title: providerID,
          description: configured ? "Set in options.meridian" : undefined,
        }, ui.select({
          // Without it, every menu opens below the first row.
          key: providerID,
          options: sourcesFor(choice),
          value: source,
          disabled: current.isSaving,
          onChange: ({ value }: { value?: string }) => {
            const next = SOURCES.find((option) => option.value === value);
            if (!current.isSaving && next && next.value !== source)
              void load(current, { providerID, scope, source: next.value });
          },
        }));
      });
      children.push(ui.settingsList({ title: "Quota source" }, rows));
    }
    return ui.col({ gap: 12 }, children);
  }

  function reset() {
    if (page) page.isOld = true;
  }

  return { render, reset };
}
