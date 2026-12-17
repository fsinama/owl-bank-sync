// Lecture groupée : toutes les opérations des comptes suivis, sans doublon, sur une fenêtre de jours.
import type { BankOperation, BankProvider, ProviderName, TrackedAccount } from "./types.ts";

const DAY_MS = 86_400_000;
export const MAX_LOOKBACK_DAYS = 730;

export interface CollectOptions {
  accounts: TrackedAccount[];
  /** Agrégateur des comptes qui n'en précisent pas. */
  defaultProvider: ProviderName;
  /** Fabrique d'adaptateurs : un seul est créé par agrégateur. */
  providerFor: (name: ProviderName) => BankProvider;
  days?: number;
  dateFrom?: string;
  dateTo?: string;
}

export interface CollectedOperation extends BankOperation {
  accountName: string | null;
  target: string | null;
}

/** Premier jour d'une fenêtre de `days` jours finissant aujourd'hui. */
export function lookbackStart(days: number, now = Date.now()): string {
  const bounded = Math.min(Math.max(Math.trunc(days) || 1, 1), MAX_LOOKBACK_DAYS);
  return new Date(now - bounded * DAY_MS).toISOString().slice(0, 10);
}

/** Lit chaque compte l'un après l'autre (les banques limitent le débit) et retire les doublons. */
export async function collectOperations(options: CollectOptions): Promise<CollectedOperation[]> {
  const providers = new Map<ProviderName, BankProvider>();
  const seen = new Set<string>();
  const collected: CollectedOperation[] = [];
  const dateFrom = options.dateFrom ?? lookbackStart(options.days ?? 7);
  for (const account of options.accounts) {
    const providerName = account.provider ?? options.defaultProvider;
    let provider = providers.get(providerName);
    if (provider === undefined) {
      provider = options.providerFor(providerName);
      providers.set(providerName, provider);
    }
    const operations = await provider.listOperations(account.accountId, {
      dateFrom,
      ...(options.dateTo ? { dateTo: options.dateTo } : {}),
    });
    for (const operation of operations) {
      if (seen.has(operation.id)) {
        continue;
      }
      seen.add(operation.id);
      collected.push({
        ...operation,
        accountName: account.name ?? null,
        target: account.target ?? null,
      });
    }
  }
  return collected.sort((left, right) => left.bookingDate.localeCompare(right.bookingDate));
}
