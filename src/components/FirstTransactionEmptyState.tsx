import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";

export function FirstTransactionEmptyState() {
  const t = messages[useLocale()];
  return (
    <div class="empty-state">
      <p class="empty-state-title">{t.emptyTitle}</p>
      <p class="empty-state-description">{t.emptyHint}</p>
      <a class="btn btn-primary" href="#/home">{t.emptyAction}</a>
    </div>
  );
}
