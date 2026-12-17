import type { Device } from "@scrypted/sdk";

export const discovered: Device[] = [];
export const logged: string[] = [];
export const storage = new Map<string, string>();
export const state: Record<string, unknown> = {};

export const deviceManager = {
  getDeviceLogger: () => undefined,
  getDeviceConsole: () => ({
    log: (...line: unknown[]) => logged.push(line.join(" ")),
    error: (...line: unknown[]) => logged.push(line.join(" "))
  }),
  getDeviceStorage: () => ({
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key)
  }),
  getDeviceState: () => state,
  onDeviceEvent: async () => {},
  onDeviceDiscovered: async (device: Device) => {
    discovered.push(device);
    return device.nativeId;
  }
};

// the sdk reads these globals once, when it is first imported
Object.assign(globalThis, {
  deviceManager,
  mediaManager: { createFFmpegMediaObject: async (input: unknown) => input },
  systemManager: {},
  endpointManager: {},
  pluginHostAPI: {}
});

// the sdk warns on import that sdk.json is missing, a file only the scrypted server has
console.warn = () => {};
