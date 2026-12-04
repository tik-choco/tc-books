import { useEffect, useState } from "preact/hooks";
import { Copy, Link2, LogIn, Share2 } from "lucide-preact";
import type { Book } from "../types";
import type { LlmSettingsLocale } from "@tik-choco/mistai/preact";
import { LEDGER_MESSAGES } from "../lib/ledgerMessages";
import { ledgerSyncStatus, subscribeLedgerSync } from "../lib/ledgerNetwork";
import { bookInviteUrl } from "../lib/hashRoute";
import { joinBookByRoomId, setBookSharing } from "../lib/store";
import { validBookRoom } from "../lib/bookRoom";
import { ScopeVaultPanel } from "@tik-choco/mistvault/preact";
import type { ScopeVault } from "@tik-choco/mistvault";
import { getLedgerVaults } from "../lib/vault";
import { revokedBookRooms } from "../lib/vault/indexMetadata";

export function LedgerSharing({ book, locale, vault, canRemove, stopping }: {
  book: Book; locale: LlmSettingsLocale; vault?: ScopeVault; canRemove: boolean; stopping: boolean;
}) {
  const t = LEDGER_MESSAGES[locale];
  const [status, setStatus] = useState(() => ledgerSyncStatus(book.roomId));
  const [notice, setNotice] = useState<"copied" | "copyFailed" | "saveFailed" | null>(null);
  const [vaultView, setVaultView] = useState(() => vault?.getView());
  useEffect(() => {
    const update = () => setStatus(ledgerSyncStatus(book.roomId));
    update();
    return subscribeLedgerSync(update);
  }, [book.roomId]);
  useEffect(() => {
    setVaultView(vault?.getView());
    return vault?.subscribe(setVaultView);
  }, [vault]);

  function toggleSharing() {
    if (book.shared && !window.confirm(t.stopConfirm)) return;
    const saved = book.shared ? getLedgerVaults().stopSharing(book) : setBookSharing(book.id, true);
    setNotice(saved ? null : "saveFailed");
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("copied");
    } catch { setNotice("copyFailed"); }
  }

  const ready = vaultView && (vaultView.config.by || vaultView.room || vaultView.mode === "off");
  const invite = book.shared && ready ? bookInviteUrl(book.roomId, vaultView.config) : null;
  return (
    <div class="settings-ledger-share">
      <div class="settings-ledger-actions">
        <button type="button" class="settings-btn settings-btn-ghost" disabled={stopping || (book.shared && !canRemove)}
          aria-busy={stopping || undefined}
          aria-describedby={book.shared && !canRemove ? `restore-${book.id}` : undefined} onClick={toggleSharing}>
          <Share2 size={15} /> {stopping ? t.stopping : book.shared ? t.stop : t.share}
        </button>
        <span class="settings-field-hint" role="status">
          {t[status.phase]} · {t.peers.replace("{count}", String(status.peers.length))}
        </span>
      </div>
      {!canRemove && <p class="settings-hint" id={`restore-${book.id}`}>{t.waitForRestore}</p>}
      {invite && (
        <>
          <p class="settings-hint">{t.warning}</p>
          <label class="settings-field">
            <span>{t.invite}</span>
            <input readOnly value={invite} />
          </label>
          <div class="settings-ledger-actions">
            <button type="button" class="settings-btn settings-btn-ghost" onClick={() => { void copy(invite); }}>
              <Link2 size={15} /> {t.copyLink}
            </button>
            <button type="button" class="settings-btn settings-btn-ghost" onClick={() => { void copy(book.roomId); }}>
              <Copy size={15} /> {t.copyId}
            </button>
            <code class="settings-ledger-id" aria-label={t.roomId}>{book.roomId}</code>
          </div>
        </>
      )}
      {notice && <p class="settings-hint" role="status">{t[notice]}</p>}
      {vault && <div class="settings-vault"><ScopeVaultPanel vault={vault} locale={locale} /></div>}
    </div>
  );
}

export function JoinLedgerForm({ locale }: { locale: LlmSettingsLocale }) {
  const t = LEDGER_MESSAGES[locale];
  const [roomId, setRoomId] = useState("");
  const [error, setError] = useState<"invalid" | "revoked" | "saveFailed" | null>(null);
  function join(event: Event) {
    event.preventDefault();
    if (!validBookRoom(roomId)) {
      setError("invalid");
      return;
    }
    if (!joinBookByRoomId(roomId, t.joinedName)) {
      setError(revokedBookRooms().has(roomId) ? "revoked" : "saveFailed");
      return;
    }
    setRoomId("");
    setError(null);
  }
  return (
    <form class="settings-card" onSubmit={join}>
      <div class="settings-ledger-actions">
        <label class="settings-field settings-ledger-join-field">
          <span>{t.roomId}</span>
          <input value={roomId} autoCapitalize="off" spellcheck={false} aria-invalid={error === "invalid"} onInput={event => {
            setRoomId(event.currentTarget.value);
            setError(null);
          }} />
        </label>
        <button type="submit" class="settings-btn settings-btn-ghost" disabled={!roomId}>
          <LogIn size={15} /> {t.join}
        </button>
      </div>
      <p class="settings-hint">{t.warning}</p>
      {error && <p class="settings-hint" role="alert">{t[error]}</p>}
    </form>
  );
}
