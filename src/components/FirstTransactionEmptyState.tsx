export function FirstTransactionEmptyState() {
  return (
    <div class="empty-state">
      <p class="empty-state-title">まだ取引がありません</p>
      <p class="empty-state-description">家計簿で最初の支出か収入を追加してください。</p>
      <a class="btn btn-primary" href="#/home">家計簿のクイック入力へ</a>
    </div>
  );
}
