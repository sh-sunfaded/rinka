import { record } from "./common.ts";
import { loadExtensionGlobal } from "./vm-loader.ts";

export const loadCapabilities = (root: string): Record<string, unknown> =>
  record(loadExtensionGlobal(root, "capabilities.js", "rinkaCapabilities"));

export const fakeConsentStorage = (
  beforeSet?: (update: Record<string, unknown>) => Promise<void>,
) => {
  const data: Record<string, unknown> = {};
  const writes: Record<string, unknown>[] = [];
  const storage = {
    local: {
      get: async (keys: unknown) => Object.fromEntries(
        (Array.isArray(keys) ? keys : [])
          .filter((key) => typeof key === "string" && key in data)
          .map((key) => [String(key), data[String(key)]]),
      ),
      set: async (update: Record<string, unknown>) => {
        writes.push({ ...update });
        if (beforeSet !== undefined) await beforeSet(update);
        Object.assign(data, update);
      },
    },
  };
  return { data, writes, storage };
};
