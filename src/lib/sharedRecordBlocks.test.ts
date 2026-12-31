import assert from "node:assert/strict";
import { afterEach, it } from "vitest";
import { retireRecordBlocks } from "./sharedRecordBlocks";

const POINTER_KEY = "tc-shared-did-identity-cid-v1";
const KV_POINTER = "kv:tc-shared-did-identity-v1";
const ROOT = `bafyrei${"b".repeat(52)}`;
const CHUNK = `bafkrei${"a".repeat(52)}`;
const OTHER_ROOT = `bafyrei${"c".repeat(52)}`;
const OTHER_CHUNK = `bafkrei${"d".repeat(52)}`;
const NEXT_CHUNK = `bafkrei${"f".repeat(52)}`;
const PINS = "m_70696e73";
const RECORD = "a made-up record that is long enough";

const encode = (text: string) => new TextEncoder().encode(text);
const metaFile = (key: string) => `m_${Array.from(encode(key), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
const pins = (...roots: string[]) => encode(JSON.stringify({ v: 1, roots: Object.fromEntries(roots.map((root) => [root, {}])) }));

/** The manifest that mistlib writes for a file of one chunk (CBOR). */
function manifest(name: string, size: number, chunk = CHUNK): Uint8Array {
  const text = (value: string) => [...(value.length < 24 ? [0x60 + value.length] : [0x78, value.length]), ...encode(value)];
  return Uint8Array.from([0xa3, ...text("name"), ...text(name), ...text("size"), 0x18, size, ...text("chunks"), 0x81, ...text(chunk)]);
}

type Database = Record<string, [key: unknown, value: unknown][]>;

/** An origin with an old record, and the parts of localStorage, OPFS and IndexedDB that the check uses. */
function fakeOrigin() {
  const local = new Map([[POINTER_KEY, ROOT]]);
  const blocks = new Map([
    [CHUNK, encode(RECORD)],
    [ROOT, manifest("did-identity.json", RECORD.length)],
  ]);
  const meta = new Map([
    [metaFile("tc-shared-did-identity-v1"), encode(RECORD)],
    [PINS, pins(ROOT)],
  ]);
  const databases: Record<string, Database> = {};
  /** Files that were stored just now; all others are a minute old. */
  const recent = new Set([ROOT]);
  const removed: string[] = [];
  const failures = { file: "", remove: "", database: false };
  const hooks = { listDatabases: async () => Object.keys(databases).map((name): { name?: string } => ({ name })) };

  const directory = (files: Map<string, Uint8Array>) => ({
    keys: async function* () {
      yield* [...files.keys()];
    },
    getFileHandle: async (name: string) => {
      if (failures.file === name) throw new DOMException("busy", "NotReadableError");
      const content = files.get(name);
      if (!content) throw new DOMException("missing", "NotFoundError");
      return { getFile: async () => new File([content.slice()], name, { lastModified: Date.now() - (recent.has(name) ? 0 : 60_000) }) };
    },
    removeEntry: async (name: string) => {
      if (failures.remove === name) throw new DOMException("locked", "NoModificationAllowedError");
      removed.push(name);
      files.delete(name);
    },
  });
  const directories: Record<string, unknown> = { "mistlib-blocks": directory(blocks), "mistlib-meta": directory(meta) };
  const request = (result: () => unknown) => {
    const pending: { result?: unknown; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
    const settle = () =>
      queueMicrotask(() => {
        try {
          pending.result = result();
        } catch (error) {
          pending.error = error;
          return pending.onerror?.();
        }
        pending.onsuccess?.();
      });
    settle();
    return { pending, settle };
  };
  const openCursor = (entries: [unknown, unknown][]) => {
    let index = 0;
    const { pending, settle } = request(() => {
      const entry = entries[index];
      return entry
        ? {
            key: entry[0],
            value: entry[1],
            continue: () => {
              index++;
              settle();
            },
          }
        : null;
    });
    return pending;
  };
  const globals = {
    navigator: {
      storage: {
        getDirectory: async () => ({
          getDirectoryHandle: async (name: string) => {
            if (!directories[name]) throw new DOMException("missing", "NotFoundError");
            return directories[name];
          },
        }),
      },
    },
    localStorage: {
      get length() {
        return local.size;
      },
      key: (index: number) => [...local.keys()][index] ?? null,
      getItem: (key: string) => local.get(key) ?? null,
      setItem: (key: string, value: string) => void local.set(key, value),
    },
    indexedDB: {
      databases: () => hooks.listDatabases(),
      open: (name: string) =>
        request(() => {
          if (failures.database) throw new DOMException("broken", "UnknownError");
          return {
            objectStoreNames: Object.keys(databases[name]),
            close: () => {},
            transaction: (store: string) => ({ objectStore: () => ({ openCursor: () => openCursor(databases[name][store]) }) }),
          };
        }).pending,
    },
  };
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  return { local, blocks, meta, databases, recent, removed, failures, hooks, directories, pointer: () => local.get(POINTER_KEY) };
}
type Origin = ReturnType<typeof fakeOrigin>;

const names = ["navigator", "localStorage", "indexedDB"];
const originals = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
afterEach(() => {
  for (const [name, original] of originals) {
    if (original) Object.defineProperty(globalThis, name, original);
    else Reflect.deleteProperty(globalThis, name);
  }
});

/** A large file whose chunks end inside a CID, `at` characters into it. */
const cut =
  (cid: string, at: number) =>
  ({ blocks }: Origin) => {
    blocks.set(OTHER_CHUNK, encode(`link: ${cid.slice(0, at)}`));
    blocks.set(NEXT_CHUNK, encode(`${cid.slice(at)} end`));
  };
/** References that are looked for once, and those that are looked for again right before the deletion. */
const contentReferences: Record<string, (origin: Origin) => void> = {
  "the content of another block": ({ blocks }) => blocks.set(OTHER_CHUNK, encode(`link: ${ROOT}`)),
  "a CID that is cut early": cut(ROOT, 12),
  "a CID that is cut in the middle": cut(CHUNK, 30),
  "a CID that is cut late": cut(CHUNK, 50),
  "an IndexedDB key": ({ databases }) => {
    databases.example = {
      empty: [],
      files: [
        ["other", 1],
        [["file", CHUNK], 1],
      ],
    };
  },
  "an IndexedDB value": ({ databases }) => {
    databases.example = { files: [[1, { list: [null, { cid: ROOT }] }]] };
  },
  "an IndexedDB property name": ({ databases }) => {
    databases.example = { files: [[1, { [ROOT]: 1 }]] };
  },
  "an IndexedDB Map": ({ databases }) => {
    databases.example = { files: [[1, new Map([[ROOT, 1]])]] };
  },
  "an IndexedDB Set": ({ databases }) => {
    databases.example = { files: [[1, new Set([CHUNK])]] };
  },
  "IndexedDB bytes": ({ databases }) => {
    databases.example = { files: [[1, { bytes: encode(`x${CHUNK}`) }]] };
  },
  "an IndexedDB Blob": ({ databases }) => {
    databases.example = { files: [[1, { blob: new Blob([`x${ROOT}`]) }]] };
  },
  "a database with an empty name": ({ databases }) => {
    databases[""] = { files: [[1, CHUNK]] };
  },
};
const directReferences: Record<string, (origin: Origin) => void> = {
  "a user's file with the same content": ({ blocks }) => blocks.set(OTHER_ROOT, manifest("my-backup.json", RECORD.length)),
  "a user's file with the chunk among others": ({ blocks }) => blocks.set(OTHER_ROOT, encode(`x;${CHUNK}x;${OTHER_CHUNK}`)),
  "a pin of another copy": ({ blocks, meta }) => {
    blocks.set(OTHER_ROOT, manifest("tc-shared", RECORD.length));
    meta.set(PINS, pins(ROOT, OTHER_ROOT));
  },
  "a pin of the chunk": ({ meta }) => meta.set(PINS, pins(ROOT, CHUNK)),
  "a key-value entry": ({ meta }) => meta.set(metaFile("tc-example"), encode(`{"file":"${ROOT}"}`)),
  "the name of a key-value entry": ({ meta }) => meta.set(metaFile(`tc-example:${ROOT}`), encode("1")),
  "a localStorage value": ({ local }) => local.set("tc-example", `{"file":"${ROOT}"}`),
  "a localStorage key": ({ local }) => local.set(`tc-example:${CHUNK}`, "1"),
};

for (const [name, refer] of Object.entries({ ...contentReferences, ...directReferences })) {
  it(`keeps every block for ${name}`, async () => {
    const origin = fakeOrigin();
    refer(origin);
    const before = new Map(origin.blocks);
    await retireRecordBlocks(ROOT);
    assert.deepEqual(origin.blocks, before);
    assert.deepEqual(origin.removed, []);
    assert.equal(origin.pointer(), KV_POINTER);
  });
}

for (const [name, refer] of Object.entries(directReferences)) {
  it(`keeps every block for ${name} that appears during the check`, async () => {
    const origin = fakeOrigin();
    origin.hooks.listDatabases = async () => {
      refer(origin);
      return [];
    };
    await retireRecordBlocks(ROOT);
    assert.deepEqual(origin.removed, []);
    assert.equal(origin.pointer(), KV_POINTER);
  });
}

it("deletes every manifest of the record after the chunk, and nothing else", async () => {
  const origin = fakeOrigin();
  const userRoot = `bafyrei${"e".repeat(52)}`;
  origin.blocks.set(OTHER_ROOT, manifest("tc-shared", RECORD.length));
  origin.blocks.set(userRoot, manifest("notes.txt", 40, OTHER_CHUNK));
  origin.blocks.set(OTHER_CHUNK, encode("unrelated"));
  origin.meta.set(PINS, pins(ROOT, userRoot));
  origin.local.set("tc-example", userRoot);
  // mistseed's own list needs none of the blocks.
  origin.local.set("tc-shared-did-identity-old-cids-v1", ROOT);
  origin.databases.example = { files: [[1, { cid: userRoot, blob: new Blob(["unrelated"]) }]] };
  await Promise.all([retireRecordBlocks(ROOT), retireRecordBlocks(ROOT)]);
  assert.deepEqual(origin.removed, [CHUNK, OTHER_ROOT, ROOT]);
  assert.deepEqual([...origin.blocks.keys()].sort(), [OTHER_CHUNK, userRoot].sort());
  assert.equal(origin.pointer(), KV_POINTER);
});

it("keeps blocks whose manifest has another name", async () => {
  const origin = fakeOrigin();
  origin.blocks.set(ROOT, manifest("my-backup.json", RECORD.length));
  await retireRecordBlocks(ROOT);
  assert.equal(origin.blocks.size, 2);
  assert.equal(origin.pointer(), KV_POINTER);
});

it("leaves the blocks and the pointer alone when another app moves the pointer during the check", async () => {
  const origin = fakeOrigin();
  origin.hooks.listDatabases = async () => {
    origin.local.set(POINTER_KEY, OTHER_ROOT);
    return [];
  };
  await retireRecordBlocks(ROOT);
  assert.equal(origin.blocks.size, 2);
  assert.equal(origin.pointer(), OTHER_ROOT);
});

const obstacles: Record<string, (origin: Origin) => () => void> = {
  "the pins cannot be read": ({ failures }) => {
    failures.file = PINS;
    return () => {
      failures.file = "";
    };
  },
  "the pins have another format": ({ meta }) => {
    meta.set(PINS, encode('{"v":2}'));
    return () => {
      meta.set(PINS, pins(ROOT));
    };
  },
  "the key-value store is not found": ({ directories }) => {
    const meta = directories["mistlib-meta"];
    delete directories["mistlib-meta"];
    return () => {
      directories["mistlib-meta"] = meta;
    };
  },
  "a block cannot be read": ({ blocks, failures }) => {
    blocks.set(OTHER_CHUNK, encode("unrelated"));
    failures.file = OTHER_CHUNK;
    return () => {
      failures.file = "";
      blocks.delete(OTHER_CHUNK);
    };
  },
  "a database cannot be read": ({ databases, failures }) => {
    databases.example = {};
    failures.database = true;
    return () => {
      failures.database = false;
    };
  },
  "a database has no name": ({ hooks }) => {
    const { listDatabases } = hooks;
    hooks.listDatabases = async () => [{}];
    return () => {
      hooks.listDatabases = listDatabases;
    };
  },
  "another app is storing the record": ({ blocks, recent }) => {
    blocks.set(OTHER_ROOT, manifest("tc-shared", RECORD.length));
    recent.add(OTHER_ROOT);
    return () => {
      recent.delete(OTHER_ROOT);
    };
  },
  "the chunk cannot be deleted": ({ failures }) => {
    failures.remove = CHUNK;
    return () => {
      failures.remove = "";
    };
  },
};
for (const [name, obstruct] of Object.entries(obstacles)) {
  it(`changes nothing while ${name}, and finishes later`, async () => {
    const origin = fakeOrigin();
    const recover = obstruct(origin);
    const before = new Map(origin.blocks);
    await assert.rejects(retireRecordBlocks(ROOT));
    assert.deepEqual(origin.blocks, before);
    assert.equal(origin.pointer(), ROOT);
    recover();
    await retireRecordBlocks(ROOT);
    assert.equal(origin.blocks.size, 0);
    assert.equal(origin.pointer(), KV_POINTER);
  });
}

it("keeps the pointer to the old record until the check is done", async () => {
  const origin = fakeOrigin();
  let finish = () => {};
  origin.hooks.listDatabases = () =>
    new Promise((resolve) => {
      finish = () => resolve([]);
    });
  const retired = retireRecordBlocks(ROOT);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(origin.pointer(), ROOT);
  assert.equal(origin.blocks.size, 2);
  finish();
  await retired;
  assert.equal(origin.blocks.size, 0);
  assert.equal(origin.pointer(), KV_POINTER);
});
