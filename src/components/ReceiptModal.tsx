import { useEffect, useRef } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { X } from "lucide-preact";
import { useLocale } from "../lib/locale";
import { messages } from "../lib/messages";

interface Props {
  title: string;
  wide?: boolean;
  onClose: () => void;
  footer: ComponentChildren;
  children: ComponentChildren;
}

export function ReceiptModal({ title, wide, onClose, footer, children }: Props): JSX.Element {
  const t = messages[useLocale()];
  const pointerDownOnOverlay = useRef(false);
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") onClose();
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      class="rv-overlay"
      onPointerDown={(e) => {
        // テキスト選択のドラッグでオーバーレイ上に mouseup しても閉じないようにする
        pointerDownOnOverlay.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        if (pointerDownOnOverlay.current && e.target === e.currentTarget) onClose();
      }}
    >
      <div class={`rv-panel${wide ? " rv-panel--wide" : ""}`} role="dialog" aria-modal="true" aria-label={title}>
        <div class="rv-modal-header">
          <h2 class="rv-modal-title">{title}</h2>
          <button type="button" class="rv-close" onClick={onClose} title={t.close} aria-label={t.close}>
            <X size={18} />
          </button>
        </div>
        <div class="rv-modal-body">{children}</div>
        <div class="rv-modal-footer">{footer}</div>
      </div>
    </div>
  );
}
