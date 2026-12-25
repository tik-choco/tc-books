[English](ledger-sharing.en.md) · [日本語](ledger-sharing.md) · [简体中文](ledger-sharing.zh-CN.md)

# Ledger sharing and restore

When you select “Stop sharing” under “Settings” → “Ledgers”, this device immediately leaves the original shared room and switches to a new ledger ID. Previous participants keep their existing copies on their devices.

Once the first backup is saved in the new room, your personal backup is updated to point to the new ledger ID. Until then, edits you make after stopping sharing are saved on this device. If you restore from your personal backup on a new device during this period, the restore uses the latest backup from the original room. That backup may include edits or deletions made by previous participants after you stopped sharing. Until your personal backup is updated, the sharing button shows “Stopping sharing…” and can’t be used. It then shows “Share this ledger”. If personal backup is off, the button changes back as soon as the first backup is saved in the new room.

When ledger backups are enabled, you can stop sharing or delete the ledger once the initial restore finishes or the app confirms that the backup is empty. If data from an older format is being migrated, wait until it has been saved to the ledger’s own backup.

If you change the backup destination, your personal backup continues to point to the previous destination until the ledger is saved to the new one. The device that stopped sharing cannot rejoin using the original ledger ID or invite link.

If you share a ledger that has issued receipts, update the app and the CLI on every device. Older versions do not receive the receipt history and fail to load a vault that contains it (journal entries still sync peer to peer).

## When several devices change the same entry

When two devices change or delete the same journal entry, the last action is applied on every device. The earlier version stays on the device that had it. To bring it back, open "Entries replaced by another device" at the bottom of the journal. The restored version is then applied on the other devices too.

- The history also includes ordinary changes and deletions made on another device, not only conflicts.
- The history is stored on that device only. Backups and exported files do not contain it.
- Each ledger keeps its newest 1,000 versions, or fewer if they are large. Deleting a ledger also deletes its history on that device.
