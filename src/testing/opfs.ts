import { beforeEach, vi } from "vitest";

// Ledger tests switch localStorage to simulate independent devices.
const devices = new WeakMap<Storage, Map<string, Uint8Array>>();
export function files() {
  if (!devices.has(localStorage)) devices.set(localStorage, new Map());
  return devices.get(localStorage)!;
}
export const beforeWrite = vi.fn(async () => {});

beforeEach(() => {
  if (typeof window === "undefined") return;
  files().clear();
  beforeWrite.mockReset();
  Object.defineProperty(navigator, "storage", { configurable: true, value: {
    async getDirectory() {
      const disk = files();
      return {
        async getDirectoryHandle(dir: string) {
          return {
            async getFileHandle(name: string, options?: { create: boolean }) {
              const path = dir + "/" + name;
              if (!disk.has(path) && !options?.create) throw new DOMException("missing", "NotFoundError");
              return {
                async getFile() {
                  const bytes = disk.get(path)!;
                  return { size: bytes.length, arrayBuffer: async () => bytes.slice().buffer };
                },
                async createWritable() {
                  let pending: Uint8Array;
                  return {
                    async write(bytes: Uint8Array) { await beforeWrite(); pending = bytes.slice(); },
                    async close() { disk.set(path, pending); },
                    async abort() {},
                  };
                },
              };
            },
          };
        },
      };
    },
  } });
});
