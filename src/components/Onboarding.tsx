// First-run wizard shown by app.tsx as a modal overlay: welcome -> LLM
// connection (optional, used for receipt OCR) -> feature tour. Every step is
// skippable and closing at any point counts as "done" (the flag is owned by
// the caller via `onClose`) — the settings screen can re-open it any time.
// Ported from tc-town's src/components/Onboarding.tsx, trimmed to tc-books'
// simpler shape (no character creation step, no OptionsPicker dependency).

import { useState } from "preact/hooks";
import {
  ArrowLeft,
  ArrowRight,
  BookOpenText,
  ChartColumnBig,
  Check,
  Cloud,
  House,
  NotebookPen,
  Sparkles,
  X,
} from "lucide-preact";
import { BooksAiSettings } from "./BooksAiSettings";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";
import { AI_MESSAGES } from "../lib/llmMessages";
import "../styles/onboarding.css";

const STEP_COUNT = 3;

export function Onboarding(props: { onClose: () => void; onRecordExpense: () => void }) {
  const locale = useLocale();
  const t = messages[locale];
  const ai = AI_MESSAGES[locale];
  const [step, setStep] = useState(0);

  return (
    <div class="ob-overlay">
      <div class="ob-card" role="dialog" aria-modal="true" aria-label={t.setup}>
        <button class="ob-close" type="button" onClick={props.onClose} title={t.close} aria-label={t.close}>
          <X size={18} />
        </button>

        {step === 0 && (
          <div class="ob-body">
            <div class="ob-hero">
              <Sparkles size={36} />
            </div>
            <h2 class="ob-title">{t.welcome}</h2>
            <p class="ob-text">{t.welcomeIntro}</p>
            <p class="ob-text">
              {t.optionalBefore}<strong>{t.optionalConnection}</strong>{t.optionalAfter}
            </p>
          </div>
        )}

        {step === 1 && (
          <div class="ob-body">
            <p class="ob-text">{ai.setupTip}</p>
            <BooksAiSettings setupLocale={locale} />
          </div>
        )}

        {step === 2 && (
          <div class="ob-body">
            <div class="ob-step-head">
              <Check size={22} />
              <h2 class="ob-title">{t.ready}</h2>
            </div>
            <ul class="ob-feature-list">
              <li>
                <House size={16} />
                <span>
                  <strong>{t.home}</strong> — {t.tourHome}
                </span>
              </li>
              <li>
                <NotebookPen size={16} />
                <span>
                  <strong>{t.journal}</strong> — {t.tourJournal}
                </span>
              </li>
              <li>
                <BookOpenText size={16} />
                <span>
                  <strong>{t.ledger}</strong> — {t.tourLedger}
                </span>
              </li>
              <li>
                <ChartColumnBig size={16} />
                <span>
                  <strong>{t.reports}</strong> — {t.tourReports}
                </span>
              </li>
              <li>
                <Cloud size={16} />
                <span>
                  <strong>{t.backup}</strong> — {t.tourBackup}
                </span>
              </li>
            </ul>
            <p class="ob-text ob-text-subtle">{t.tourEnd}</p>
          </div>
        )}

        <footer class="ob-footer">
          <div class="ob-dots" aria-hidden="true">
            {Array.from({ length: STEP_COUNT }, (_, i) => (
              <span key={i} class={"ob-dot" + (i === step ? " is-active" : "")} />
            ))}
          </div>
          <div class="ob-footer-actions">
            {step > 0 && (
              <button class="ob-btn" type="button" onClick={() => setStep(step - 1)}>
                <ArrowLeft size={16} />
                {t.back}
              </button>
            )}
            {step === 0 && (
              <>
                <button class="ob-btn ob-btn-accent" type="button" onClick={props.onRecordExpense}>
                  {t.recordFirstExpense}
                </button>
                <button class="ob-btn" type="button" onClick={() => setStep(1)}>
                  {t.start}
                  <ArrowRight size={16} />
                </button>
              </>
            )}
            {step === 1 && (
              <button class="ob-btn ob-btn-accent" type="button" onClick={() => setStep(2)}>
                {ai.next}
                <ArrowRight size={16} />
              </button>
            )}
            {step === 2 && (
              <button class="ob-btn ob-btn-accent" type="button" onClick={props.onClose}>
                <Check size={16} />
                {t.done}
              </button>
            )}
          </div>
        </footer>
      </div>
    </div>
  );
}
