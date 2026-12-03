import { useEffect, useState } from "preact/hooks";
import type { ProviderStatus } from "@tik-choco/mistlib-mcp";
import { useLocale } from "../lib/locale";
import { currentBooksMcp, disableBooksMcp, enableBooksMcp } from "../lib/mcpProvider";

const labels = {
  ja: {
    description: "有効にすると、承認済みの接続先が帳簿とレポートを読み取れます。仕訳の追加は毎回確認します。",
    enable: "MCP を有効にする", disable: "MCP を無効にする", code: "ワンタイムコード",
    pair: "ペアリング", unpair: "ペアリングを解除", failed: "MCP の操作に失敗しました。",
    unpaired: "ペアリング待ち", connecting: "接続中", connected: "接続済み", error: "接続エラー",
  },
  en: {
    description: "Enable MCP to let an approved connection read books and reports. Each journal entry requires your confirmation.",
    enable: "Enable MCP", disable: "Disable MCP", code: "One-time code",
    pair: "Pair", unpair: "Forget pairing", failed: "The MCP operation failed.",
    unpaired: "Waiting for pairing", connecting: "Connecting", connected: "Connected", error: "Connection error",
  },
  "zh-CN": {
    description: "启用 MCP 后，获准的连接可以读取账簿和报表。每次添加分录都需要您确认。",
    enable: "启用 MCP", disable: "停用 MCP", code: "一次性配对码",
    pair: "配对", unpair: "解除配对", failed: "MCP 操作失败。",
    unpaired: "等待配对", connecting: "正在连接", connected: "已连接", error: "连接错误",
  },
};

export function BooksMcpSettings() {
  const copy = labels[useLocale()];
  const [provider, setProvider] = useState(currentBooksMcp);
  const [status, setStatus] = useState<ProviderStatus>({ state: "unpaired" });
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!provider) return;
    const unsubscribe = provider.onStatus(setStatus);
    setStatus(provider.status);
    return unsubscribe;
  }, [provider]);

  async function run(action: () => void | Promise<void>) {
    setBusy(true);
    setFailed(false);
    try {
      await action();
    } catch {
      setFailed(true);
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
          <p role="status">{copy[status.state]} {status.fingerprint && <code>{status.fingerprint}</code>}</p>
          {(!status.fingerprint || status.state === "error") && (
            <form onSubmit={event => {
              event.preventDefault();
              if (busy || !code.trim()) return;
              void run(async () => {
                await provider.pair(code.trim());
                setCode("");
              });
            }}>
              <label class="settings-field">
                {copy.code}
                <input type="password" autoComplete="off" value={code} disabled={busy}
                  onInput={event => setCode(event.currentTarget.value)} />
              </label>
              <button type="submit" disabled={busy || !code.trim()}>{copy.pair}</button>
            </form>
          )}
          <button type="button" disabled={busy} onClick={() => void run(() => provider.unpair())}>{copy.unpair}</button>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            const stopping = disableBooksMcp();
            setProvider(undefined);
            setCode("");
            await stopping;
          })}>{copy.disable}</button>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const instance = await enableBooksMcp();
          setStatus(instance.status);
          setProvider(instance);
        })}>{copy.enable}</button>
      )}
      {failed && <p role="alert">{copy.failed}</p>}
    </section>
  );
}
