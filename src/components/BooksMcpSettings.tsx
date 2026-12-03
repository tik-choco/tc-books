import { useEffect, useState } from "preact/hooks";
import type { ProviderStatus } from "@tik-choco/mistlib-mcp";
import { useLocale } from "../lib/locale";
import { currentBooksMcp, disableBooksMcp, enableBooksMcp } from "../lib/mcpProvider";

export const booksMcpLabels = {
  ja: {
    description: "mistl とペアリングして承認すると、接続先が帳簿、残高、レポートを読み取れます。仕訳の追加は毎回確認します。",
    pairingHint: "mistl mcp pair に表示されたワンタイムコードを入力してください。",
    enable: "MCP を有効にする", disable: "MCP を無効にする", code: "ワンタイムコード",
    pair: "ペアリング", unpair: "ペアリングを解除", enableFailed: "MCP を有効にできませんでした。ページを再読み込みして、もう一度有効にしてください。",
    disableFailed: "MCP 接続を終了できませんでした。ページを再読み込みして、接続を終了してください。",
    pairFailed: "mistl とペアリングできませんでした。mistl で新しいワンタイムコードを取得して、もう一度お試しください。",
    unpairFailed: "ペアリングを解除できませんでした。ページを再読み込みして、もう一度解除してください。",
    unpaired: "ペアリング待ち", connecting: "接続中", connected: "接続済み", error: "mistl に接続できませんでした。mistl が起動していることを確認し、もう一度接続してください。",
  },
  en: {
    description: "Pair with mistl and approve the connection to share books, balances, and reports. Each journal entry requires your confirmation.",
    pairingHint: "Enter the one-time code shown by mistl mcp pair.",
    enable: "Enable MCP", disable: "Disable MCP", code: "One-time code",
    pair: "Pair", unpair: "Forget pairing", enableFailed: "Could not enable MCP. Reload the page and try enabling it again.",
    disableFailed: "Could not close the MCP connection. Reload the page to close it.",
    pairFailed: "Could not pair with mistl. Get a new one-time code from mistl and try again.",
    unpairFailed: "Could not forget the pairing. Reload the page and try again.",
    unpaired: "Waiting for pairing", connecting: "Connecting", connected: "Connected", error: "Could not connect to mistl. Make sure mistl is running, then try connecting again.",
  },
  "zh-CN": {
    description: "与 mistl 配对并批准连接后，客户端可以读取账簿、余额和报表。每次添加分录都需要您确认。",
    pairingHint: "请输入 mistl mcp pair 显示的一次性配对码。",
    enable: "启用 MCP", disable: "停用 MCP", code: "一次性配对码",
    pair: "配对", unpair: "解除配对", enableFailed: "无法启用 MCP。请重新加载页面，然后再次启用。",
    disableFailed: "无法关闭 MCP 连接。请重新加载页面以关闭连接。",
    pairFailed: "无法与 mistl 配对。请从 mistl 获取新的一次性配对码后重试。",
    unpairFailed: "无法解除配对。请重新加载页面后重试。",
    unpaired: "等待配对", connecting: "正在连接", connected: "已连接", error: "无法连接到 mistl。请确认 mistl 正在运行，然后重新连接。",
  },
};

type ActionError = "enableFailed" | "disableFailed" | "pairFailed" | "unpairFailed";

export function BooksMcpSettings() {
  const copy = booksMcpLabels[useLocale()];
  const [provider, setProvider] = useState(currentBooksMcp);
  const [status, setStatus] = useState<ProviderStatus>({ state: "unpaired" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<ActionError>();
  const error = actionError ?? (provider && status.state === "error" ? "error" : undefined);
  useEffect(() => {
    if (!provider) return;
    const unsubscribe = provider.onStatus(setStatus);
    setStatus(provider.status);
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

  return (
    <section class="settings-section" aria-labelledby="books-mcp-heading">
      <h2 class="settings-heading" id="books-mcp-heading">MCP</h2>
      <p class="settings-field-hint">{copy.description}</p>
      {provider ? (
        <>
          {(status.state !== "error" || status.fingerprint) && (
            <p role="status">
              {status.state !== "error" && copy[status.state]} {status.fingerprint && <code>{status.fingerprint}</code>}
            </p>
          )}
          {!status.fingerprint && status.state !== "connecting" && (
            <form onSubmit={event => {
              event.preventDefault();
              if (busy || !code.trim()) return;
              void run("pairFailed", async () => {
                await provider.pair(code.trim());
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
              <button type="submit" disabled={busy || !code.trim()}>{copy.pair}</button>
            </form>
          )}
          <button type="button" disabled={busy} onClick={() => void run("unpairFailed", async () => {
            await provider.unpair();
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
      {error && <p role="alert">{copy[error]}</p>}
    </section>
  );
}
