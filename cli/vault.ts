// MistVault: the same encrypted backup and device sync as the app's settings,
// with the same settings in the library (the app's localStorage keys).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defaultSettings, deriveAutoRoom, generateVaultCode, loadAppState, loadSettings, parseVaultCode, saveSettings, validVaultRoom } from '@tik-choco/mistvault';
import type { VaultMode } from '@tik-choco/mistvault';
import { VAULT_APP } from '../src/lib/vault/adapter.ts';
import { BROWSER_HELP } from './browser.ts';
import { flag, opt, string, UsageError } from './command.ts';
import type { Command, Output, Values } from './command.ts';
import { syncLibrary } from './sync.ts';

export const VAULT_HELP = `MistVault (encrypted backup and sync with the app on other devices, through your mistl node)
  vault status                         Show the MistVault settings
  vault enable, vault disable          Turn it on (with a new code, or the one kept) or off
  vault code                           Show the secret code to enter in the app on another device
  vault import <file>                  Use the code of another device (- reads it from standard input)
  vault room <auto | room>             Choose the room of the mistl node that keeps the vault
  vault sync [--watch] [--wait <seconds>]
                                       Sync once (and the vaults of shared ledgers), or until Ctrl+C

${BROWSER_HELP}`;

async function vaultStatus(): Promise<Output> {
  const { mode, code, room: custom } = loadSettings(localStorage);
  const { savedAt, restoredAt } = loadAppState(VAULT_APP, localStorage);
  const room = mode === 'off' || !code ? null : mode === 'custom' ? custom : await deriveAutoRoom('tc-vault', code);
  const synced = Math.max(savedAt, restoredAt);
  return {
    text: !room ? 'MistVault is off' : [
      'MistVault is on', `Room: ${room}`, `Last synced: ${synced ? new Date(synced).toISOString() : 'never'}`,
      ...(synced ? [] : [`Let your mistl node keep it with: mistl escrow rooms add ${room}`]),
    ].join('\n'),
    json: { enabled: !!room, mode, room, savedAt: savedAt || null, restoredAt: restoredAt || null },
  };
}

function configure(mode: VaultMode, change: { code?: string; room?: string } = {}): Promise<Output> {
  const current = loadSettings(localStorage);
  saveSettings({ ...defaultSettings(), rev: current.rev, code: change.code ?? (current.code || generateVaultCode()), mode, room: change.room ?? '' }, localStorage);
  return vaultStatus();
}

function requireVault() {
  const settings = loadSettings(localStorage);
  if (settings.mode === 'off' || !settings.code) throw new Error('MistVault is off; use "vault enable" or "vault import" first');
  return settings;
}

function seconds(values: Values): number {
  const text = opt(values, 'wait');
  if (text === undefined) return 60;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1 || value > 3600) throw new UsageError('--wait must be a whole number of seconds from 1 to 3600');
  return value;
}

export const VAULT_COMMANDS: Record<string, Command> = {
  'vault status': { args: [0, 0], run: vaultStatus },
  'vault enable': { args: [0, 0], run: () => configure('auto') },
  'vault disable': {
    args: [0, 0],
    run: () => (loadSettings(localStorage).code ? configure('off') : vaultStatus()),
  },
  'vault code': {
    args: [0, 0],
    run() {
      const { code } = requireVault();
      return { text: code, json: { code } };
    },
  },
  'vault import': {
    args: [1, 1],
    async run({ io }, [file]) {
      const text = file === '-' ? await io.stdin() : readFileSync(resolve(io.cwd, file), 'utf8');
      const code = parseVaultCode(text.trim());
      if (!code) throw new Error('This is not a MistVault code');
      return configure('auto', { code });
    },
  },
  'vault room': {
    args: [1, 1],
    run(_, [room]) {
      requireVault();
      if (room === 'auto') return configure('auto');
      if (!validVaultRoom(room)) throw new UsageError('This is not a valid room');
      return configure('custom', { room });
    },
  },
  'vault sync': {
    args: [0, 0],
    long: true,
    options: { watch: flag, wait: string },
    async run({ io, store }, _, values) {
      requireVault();
      const result = await syncLibrary(io, store.library, { watch: values.watch === true, seconds: seconds(values) });
      const status = await vaultStatus();
      return { text: `${status.text}\nLedgers synced: ${result.ledgers.length}`, json: { ...status.json, ledgers: result.ledgers } };
    },
  },
};
