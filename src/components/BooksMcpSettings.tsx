import { useEffect, useState } from "preact/hooks";
import type { ProviderStatus } from "@tik-choco/mistlib-mcp";
import type { Book } from "../types";
import { entryDebitTotal } from "../lib/journal";
import { useLocale } from "../lib/locale";
import { isMcpAccessStorageKey, loadMcpPermissions, mcpBookKey, MCP_SCOPES, saveMcpScope, type McpScope, type McpScopes } from "../lib/mcpAccess";
import { booksMcpNeedsApproval, currentBooksMcp, disableBooksMcp, enableBooksMcp, pairBooksMcp, subscribeBooksMcp } from "../lib/mcpProvider";
import { getActiveBook, loadBooks, loadMcpJournalHistory, subscribeBooks, undoMcpChange } from "../lib/store";

export const booksMcpLabels = {
  ja: {
    description: "mistl との接続で共有する帳簿とアクセス範囲を選べます。",
    permissions: "帳簿ごとのアクセス",
    permissionsHint: "書き込みと削除の承認は mistl で行います。ここでは、帳簿ごとにその承認を適用する範囲を選べます。",
    scopes: { none: "アクセスなし", read: "読み取りのみ", gateway: "mistl で承認した範囲", write: "読み取りと承認済みの追加", destructive: "読み取りと承認済みの編集・削除" },
    scopeFailed: "アクセス範囲を保存できませんでした。もう一度お試しください。",
    history: "このブラウザーの操作履歴", historyFailed: "操作履歴を読み込めませんでした。", noHistory: "まだ接続先からの変更はありません。",
    add_journal_entry: "仕訳を追加", update_journal_entry: "仕訳を編集", delete_journal_entry: "仕訳を削除",
    undo: "追加を取り消す", undoUpdate: "編集を取り消す", undoDelete: "削除を取り消す", undone: "取り消し済み", undoFailed: "操作を取り消せませんでした。仕訳の現在の状態を確認してください。",
    pairingHint: "mistl mcp pair に表示されたワンタイムコードを入力してください。",
    enable: "MCP を有効にする", disable: "MCP を無効にする", code: "ワンタイムコード",
    pair: "ペアリング", unpair: "ペアリングを解除", enableFailed: "MCP を有効にできませんでした。ページを再読み込みして、もう一度有効にしてください。",
    disableFailed: "MCP 接続を終了できませんでした。ページを再読み込みして、接続を終了してください。",
    pairFailed: "mistl とペアリングできませんでした。mistl で新しいワンタイムコードを取得して、もう一度お試しください。",
    unpairFailed: "ペアリングを解除できませんでした。ページを再読み込みして、もう一度解除してください。",
    unpaired: "ペアリング待ち", connecting: "接続中", connected: "接続済み",
    awaitingApproval: "接続済み・mistl での承認待ち",
    approvalHint: "接続できましたが、ツールを使うには mistl でツール一覧を承認する必要があります。mistl mcp pair の画面に確認が表示されたら承認してください。表示されない場合は、2分以内に次の手順で承認できます。",
    approvalFind: "次のコマンドを実行し、phase が namespace、state が pending の行の id を控えます。",
    approvalApprove: "その id を指定して承認します。仕訳の追加も許可する場合は、末尾に --write を付けます。",
    error: "mistl に接続できませんでした。mistl が起動していることを確認し、もう一度接続してください。",
  },
  en: {
    description: "Choose which books to share with mistl and what the connection can access.",
    permissions: "Access by book",
    permissionsHint: "Approve writes and deletions in mistl. Choose which of those permissions apply to each book here.",
    scopes: { none: "No access", read: "Read only", gateway: "Permissions approved in mistl", write: "Read and approved additions", destructive: "Read and approved edits and deletions" },
    scopeFailed: "Could not save access. Try again.",
    history: "Activity on this browser", historyFailed: "Could not load activity.", noHistory: "No changes from the connection yet.",
    add_journal_entry: "Added journal entry", update_journal_entry: "Edited journal entry", delete_journal_entry: "Deleted journal entry",
    undo: "Undo addition", undoUpdate: "Undo edit", undoDelete: "Undo deletion", undone: "Undone", undoFailed: "Could not undo the change. Check the current journal entry.",
    pairingHint: "Enter the one-time code shown by mistl mcp pair.",
    enable: "Enable MCP", disable: "Disable MCP", code: "One-time code",
    pair: "Pair", unpair: "Forget pairing", enableFailed: "Could not enable MCP. Reload the page and try enabling it again.",
    disableFailed: "Could not close the MCP connection. Reload the page to close it.",
    pairFailed: "Could not pair with mistl. Get a new one-time code from mistl and try again.",
    unpairFailed: "Could not forget the pairing. Reload the page and try again.",
    unpaired: "Waiting for pairing", connecting: "Connecting", connected: "Connected",
    awaitingApproval: "Connected, waiting for approval in mistl",
    approvalHint: "The connection works, but mistl has to approve the tool list before the tools can be used. Approve it when mistl mcp pair asks. If it does not ask, approve it within two minutes as follows.",
    approvalFind: "Run this command and note the id of the row whose phase is namespace and state is pending.",
    approvalApprove: "Approve that id. To also allow journal additions, add --write at the end.",
    error: "Could not connect to mistl. Make sure mistl is running, then try connecting again.",
  },
  "zh-CN": {
    description: "选择与 mistl 共享的账簿及其访问范围。",
    permissions: "各账簿的访问权限",
    permissionsHint: "请在 mistl 中批准写入和删除权限，然后在这里选择每本账簿适用的权限。",
    scopes: { none: "禁止访问", read: "只读", gateway: "使用 mistl 批准的权限", write: "读取和已批准的新增", destructive: "读取和已批准的编辑与删除" },
    scopeFailed: "无法保存访问权限，请重试。",
    history: "此浏览器上的操作记录", historyFailed: "无法加载操作记录。", noHistory: "连接方尚未进行任何更改。",
    add_journal_entry: "添加了分录", update_journal_entry: "编辑了分录", delete_journal_entry: "删除了分录",
    undo: "撤销添加", undoUpdate: "撤销编辑", undoDelete: "撤销删除", undone: "已撤销", undoFailed: "无法撤销该操作，请检查当前分录。",
    pairingHint: "请输入 mistl mcp pair 显示的一次性配对码。",
    enable: "启用 MCP", disable: "停用 MCP", code: "一次性配对码",
    pair: "配对", unpair: "解除配对", enableFailed: "无法启用 MCP。请重新加载页面，然后再次启用。",
    disableFailed: "无法关闭 MCP 连接。请重新加载页面以关闭连接。",
    pairFailed: "无法与 mistl 配对。请从 mistl 获取新的一次性配对码后重试。",
    unpairFailed: "无法解除配对。请重新加载页面后重试。",
    unpaired: "等待配对", connecting: "正在连接", connected: "已连接",
    awaitingApproval: "已连接，等待在 mistl 中批准",
    approvalHint: "连接成功，但需要先在 mistl 中批准工具列表才能使用工具。如果 mistl mcp pair 显示确认提示，请批准。如果没有显示，请在两分钟内按以下步骤批准。",
    approvalFind: "运行以下命令，记下 phase 为 namespace 且 state 为 pending 的那一行的 id。",
    approvalApprove: "使用该 id 进行批准。如需同时允许添加分录，请在末尾加上 --write。",
    error: "无法连接到 mistl。请确认 mistl 正在运行，然后重新连接。",
  },
};

type ActionError = "enableFailed" | "disableFailed" | "pairFailed" | "unpairFailed" | "scopeFailed" | "undoFailed";

function defaultScopes(): McpScopes {
  return { [mcpBookKey(getActiveBook())]: "read" };
}

function readHistory(books: Book[]) {
  try {
    return books.flatMap(book => loadMcpJournalHistory(book).map(change => ({ book, ...change })))
      .sort((a, b) => (b.at ?? b.entry.createdAt).localeCompare(a.at ?? a.entry.createdAt));
  } catch {
    return undefined;
  }
}

export function BooksMcpSettings() {
  const locale = useLocale();
  const copy = booksMcpLabels[locale];
  const yen = new Intl.NumberFormat(locale, { style: "currency", currency: "JPY" });
  const [provider, setProvider] = useState(currentBooksMcp);
  const [needsApproval, setNeedsApproval] = useState(booksMcpNeedsApproval);
  const [status, setStatus] = useState<ProviderStatus>({ state: "unpaired" });
  const [books, setBooks] = useState(loadBooks);
  const [history, setHistory] = useState(() => readHistory(books));
  const [permissions, setPermissions] = useState(() => loadMcpPermissions(books));
  const [draftScopes, setDraftScopes] = useState(defaultScopes);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<ActionError>();
  const awaitingApproval = status.state === "connected" && needsApproval;
  const error = actionError ?? (provider && status.state === "error" ? "error" : undefined);
  useEffect(() => subscribeBooks(() => {
    const currentBooks = loadBooks();
    setBooks(currentBooks);
    setHistory(readHistory(currentBooks));
    setPermissions(loadMcpPermissions(currentBooks));
  }), []);
  useEffect(() => {
    function onStorage(event: StorageEvent) {
      if (!isMcpAccessStorageKey(event.key)) return;
      setPermissions(loadMcpPermissions(loadBooks()));
      setNeedsApproval(booksMcpNeedsApproval());
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
  useEffect(() => {
    // MCP can start on page load, stop from another tab or be approved in mistl while this is open.
    const update = () => {
      setProvider(currentBooksMcp());
      setNeedsApproval(booksMcpNeedsApproval());
    };
    update();
    return subscribeBooksMcp(update);
  }, []);
  useEffect(() => {
    if (!provider) return;
    const update = (next: ProviderStatus) => {
      setStatus(next);
      // A new pairing is not approved, whatever the previous one was.
      setNeedsApproval(booksMcpNeedsApproval());
    };
    const unsubscribe = provider.onStatus(update);
    update(provider.status);
    return unsubscribe;
  }, [provider]);

  async function run(message: ActionError, action: () => void | Promise<void>) {
    setBusy(true);
    setActionError(undefined);
    try {
      await action();
    } catch {
      setActionError(message);
    } finally {
      setBusy(false);
    }
  }

  function scopeFields(scopes: McpScopes, update: (book: Book, scope: McpScope) => void) {
    return (
      <fieldset class="settings-mcp-scopes" disabled={busy}>
        <legend>{copy.permissions}</legend>
        <p class="settings-field-hint">{copy.permissionsHint}</p>
        {books.map(book => (
          <label key={mcpBookKey(book)} class="settings-field">
            {book.name}
            <select value={scopes[mcpBookKey(book)] ?? "none"}
              onChange={event => update(book, event.currentTarget.value as McpScope)}>
              {MCP_SCOPES.map(scope => <option key={scope} value={scope}>{copy.scopes[scope]}</option>)}
            </select>
          </label>
        ))}
      </fieldset>
    );
  }

  return (
    <section class="settings-section" aria-labelledby="books-mcp-heading">
      <h2 class="settings-heading" id="books-mcp-heading">MCP</h2>
      <p class="settings-field-hint">{copy.description}</p>
      {provider ? (
        <>
          {(status.state !== "error" || status.fingerprint) && (
            <p role="status">
              {awaitingApproval ? copy.awaitingApproval : status.state !== "error" && copy[status.state]} {status.fingerprint && <code>{status.fingerprint}</code>}
            </p>
          )}
          {awaitingApproval && (
            <div class="settings-mcp-approval">
              <p class="settings-field-hint">{copy.approvalHint}</p>
              <ol>
                <li>{copy.approvalFind} <code>mistl mcp pair-status</code></li>
                <li>{copy.approvalApprove} <code>mistl mcp approve &lt;id&gt;</code></li>
              </ol>
            </div>
          )}
          {!permissions && !status.fingerprint && status.state !== "connecting" && (
            <form onSubmit={event => {
              event.preventDefault();
              if (busy || !code.trim()) return;
              void run("pairFailed", async () => {
                await pairBooksMcp(code.trim(), draftScopes);
                setPermissions(loadMcpPermissions(loadBooks()));
                setDraftScopes(defaultScopes());
                setCode("");
              });
            }}>
              <p class="settings-field-hint" id="books-mcp-pairing-hint">{copy.pairingHint}</p>
              <label class="settings-field">
                {copy.code}
                <input type="password" autoComplete="off" value={code} disabled={busy}
                  aria-describedby="books-mcp-pairing-hint"
                  onInput={event => setCode(event.currentTarget.value)} />
              </label>
              {scopeFields(draftScopes, (book, scope) => setDraftScopes(scopes => ({ ...scopes, [mcpBookKey(book)]: scope })))}
              <button type="submit" disabled={busy || !code.trim()}>{copy.pair}</button>
            </form>
          )}
          <button type="button" disabled={busy} onClick={() => void run("unpairFailed", async () => {
            await provider.unpair();
            setPermissions(loadMcpPermissions(loadBooks()));
            setDraftScopes(defaultScopes());
            setCode("");
          })}>{copy.unpair}</button>
          <button type="button" disabled={busy} onClick={() => void run("disableFailed", async () => {
            const stopping = disableBooksMcp();
            setProvider(undefined);
            setCode("");
            await stopping;
          })}>{copy.disable}</button>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={() => void run("enableFailed", async () => {
          const instance = await enableBooksMcp();
          setStatus(instance.status);
          setProvider(instance);
        })}>{copy.enable}</button>
      )}
      {permissions && scopeFields(permissions.scopes, (book, scope) => void run("scopeFailed", () => {
        try {
          saveMcpScope(permissions.key, book, scope);
        } finally {
          setPermissions(loadMcpPermissions(loadBooks()));
        }
      }))}
      <details>
        <summary>{copy.history}</summary>
        {!history && <p role="alert">{copy.historyFailed}</p>}
        {history?.length === 0 && <p>{copy.noHistory}</p>}
        {!!history?.length && (
          <ul class="settings-mcp-history">
            {history.map(({ book, tool, entry, canUndo, undoneAt, index, at }) => (
              <li key={JSON.stringify([book.id, index])}>
                <time dateTime={at ?? entry.createdAt}>{new Date(at ?? entry.createdAt).toLocaleString(locale)}</time>
                <p>{book.name} · {copy[tool]} · {entry.date} · {yen.format(entryDebitTotal(entry))}</p>
                {entry.description && <p>{entry.description}</p>}
                {undoneAt && <p>{copy.undone} · <time dateTime={undoneAt}>{new Date(undoneAt).toLocaleString(locale)}</time></p>}
                {canUndo && <button type="button" disabled={busy} onClick={() => void run("undoFailed", () => {
                  if (!undoMcpChange(book, index)) throw new Error("Journal entry changed");
                })}>{tool === "update_journal_entry" ? copy.undoUpdate : tool === "delete_journal_entry" ? copy.undoDelete : copy.undo}</button>}
              </li>
            ))}
          </ul>
        )}
      </details>
      {error && <p role="alert">{copy[error]}</p>}
    </section>
  );
}
