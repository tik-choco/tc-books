import type { Account, AccountType } from '../src/types.ts';
import { BOOK_OPTION, findAccountRef, flag, isOn, openBook, opt, string, table } from './command.ts';
import type { Command, Ctx, Values } from './command.ts';

export const ACCOUNT_HELP = `Accounts
  accounts [--all] [--type <type>]     List accounts (archived ones only with --all)
  account add <code> <name> --type <type> [--quick] [--payment]
                                       Add an account; type is asset, liability, equity, revenue or expense
  account archive <account>            Hide an account from new entries
  account unarchive <account>          Make an archived account available again`;

export const ACCOUNT_TYPES: AccountType[] = ['asset', 'liability', 'equity', 'revenue', 'expense'];

export function parseType(value: string): AccountType {
  const type = ACCOUNT_TYPES.find((item) => item === value);
  if (!type) throw new Error(`Unknown type: ${value}. Use ${ACCOUNT_TYPES.join(', ')}`);
  return type;
}

function flags(account: Account): string {
  return [account.quickCategory && 'quick', account.paymentMethod && 'payment', account.archived && 'archived'].filter(Boolean).join(',');
}

function setArchived(ctx: Ctx, ref: string, values: Values, archived: boolean) {
  const { book, accounts } = openBook(ctx, values);
  const account: Account = { ...findAccountRef(accounts, ref), archived };
  ctx.store.putAccount(book.id, account);
  return { text: `${archived ? 'Archived' : 'Unarchived'} account ${account.code} ${account.name}`, json: { bookId: book.id, account } };
}

export const ACCOUNT_COMMANDS: Record<string, Command> = {
  accounts: {
    args: [0, 0],
    options: { ...BOOK_OPTION, all: flag, type: string },
    run(ctx, _args, values) {
      const { book, accounts: all } = openBook(ctx, values);
      const type = opt(values, 'type');
      if (type !== undefined) parseType(type);
      const accounts = all.filter((account) => (isOn(values, 'all') || !account.archived) && (type === undefined || account.type === type));
      const rows = accounts.map((account) => [account.code, account.id, account.name, account.type, flags(account)]);
      return { text: table(rows), json: { bookId: book.id, accounts } };
    },
  },
  'account add': {
    args: [2, 2],
    options: { ...BOOK_OPTION, type: string, quick: flag, payment: flag },
    run(ctx, [code, name], values) {
      const { book, accounts } = openBook(ctx, values);
      const typeValue = opt(values, 'type');
      if (typeValue === undefined) throw new Error('--type is required');
      const type = parseType(typeValue);
      const cleanCode = code.trim();
      const cleanName = name.trim();
      if (!cleanCode || !cleanName) throw new Error('The account needs a code and a name');
      if (accounts.some((account) => !account.archived && account.code === cleanCode)) throw new Error(`The code ${cleanCode} is already used`);
      const account: Account = { id: crypto.randomUUID(), code: cleanCode, name: cleanName, type, isCustom: true };
      if (isOn(values, 'quick')) account.quickCategory = true;
      if (isOn(values, 'payment')) account.paymentMethod = true;
      ctx.store.putAccount(book.id, account);
      return { text: `Added account ${account.code} ${account.name} (${account.id})`, json: { bookId: book.id, account } };
    },
  },
  'account archive': {
    args: [1, 1],
    options: BOOK_OPTION,
    run: (ctx, [ref], values) => setArchived(ctx, ref, values, true),
  },
  'account unarchive': {
    args: [1, 1],
    options: BOOK_OPTION,
    run: (ctx, [ref], values) => setArchived(ctx, ref, values, false),
  },
};
