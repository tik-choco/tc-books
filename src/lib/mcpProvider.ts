import type { Provider } from "@tik-choco/mistlib-mcp";
import { getLocale } from "./locale";
import { localNodeId } from "./mistClient";
import { createBooksSharedNode } from "./network";
import { loadBooks } from "./store";

let provider: Provider | undefined;

export function currentBooksMcp() {
  return provider;
}

export async function enableBooksMcp(): Promise<Provider> {
  if (provider) return provider;
  const [{ createProvider, fromSharedNodeScope }, { registerBooksTools }] = await Promise.all([
    import("@tik-choco/mistlib-mcp"),
    import("./mcpTools"),
  ]);
  if (provider) return provider;
  const instance = createProvider({
    namespace: "tc-books",
    title: "tc-books",
    transport: fromSharedNodeScope(createBooksSharedNode, localNodeId()),
    confirm: ({ arguments: args, signal }) => {
      if (provider !== instance || signal.aborted) return false;
      const book = loadBooks().find(item => item.id === args.bookId);
      if (!book) return false;
      const prompt = {
        ja: "この帳簿に仕訳を追加しますか？",
        en: "Add this journal entry to the book?",
        "zh-CN": "要将此分录添加到该账簿吗？",
      }[getLocale()];
      return window.confirm(`${prompt}\n\n${JSON.stringify({ book: book.name, ...args }, null, 2)}`);
    },
  });
  try {
    registerBooksTools(instance, () => provider === instance);
    provider = instance;
    return instance;
  } catch (error) {
    await instance.dispose().catch(() => {});
    throw error;
  }
}

export async function disableBooksMcp() {
  const instance = provider;
  provider = undefined;
  await instance?.dispose();
}
