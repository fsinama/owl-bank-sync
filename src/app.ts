// Actions communes à la ligne de commande et à l'API HTTP, branchées sur les variables d'environnement.
import {
  ConfigError,
  createProvider,
  defaultProviderName,
  type Environment,
  isProviderName,
  trackedAccounts,
} from "./config.ts";
import { MyPixelleClient, type PushSummary, pushToMyPixelle } from "./sinks/mypixelle.ts";
import { type CollectedOperation, collectOperations } from "./sync.ts";
import type { BankProvider, FetchLike, ProviderName, TrackedAccount } from "./types.ts";

export interface AppContext {
  environment: Environment;
  fetchImpl?: FetchLike;
  /** Remplace la fabrique d'adaptateurs (tests, agrégateur maison). */
  providerFor?: (name: ProviderName) => BankProvider;
}

export function resolveProviderName(context: AppContext, requested?: unknown): ProviderName {
  if (requested === undefined || requested === null || requested === "") {
    return defaultProviderName(context.environment);
  }
  if (!isProviderName(requested)) {
    throw new ConfigError(`Unknown provider: ${String(requested).slice(0, 40)}`);
  }
  return requested;
}

export function providerFactory(context: AppContext): (name: ProviderName) => BankProvider {
  return (
    context.providerFor ?? ((name) => createProvider(name, context.environment, context.fetchImpl))
  );
}

export interface ReadRequest {
  provider?: ProviderName;
  accounts?: TrackedAccount[];
  days?: number;
  dateFrom?: string;
  dateTo?: string;
}

export async function readOperations(
  context: AppContext,
  request: ReadRequest,
): Promise<CollectedOperation[]> {
  const accounts =
    request.accounts && request.accounts.length > 0
      ? request.accounts
      : trackedAccounts(context.environment);
  if (accounts.length === 0) {
    throw new ConfigError("No account to read: pass accounts or set OWL_BANK_ACCOUNTS");
  }
  const days = request.days ?? Number(context.environment.OWL_BANK_DAYS ?? 7);
  return collectOperations({
    accounts,
    defaultProvider: request.provider ?? defaultProviderName(context.environment),
    providerFor: providerFactory(context),
    days,
    ...(request.dateFrom ? { dateFrom: request.dateFrom } : {}),
    ...(request.dateTo ? { dateTo: request.dateTo } : {}),
  });
}

export interface SyncRequest extends ReadRequest {
  apply?: boolean;
  categorize?: boolean;
}

function requiredVariable(environment: Environment, variableName: string): string {
  const value = environment[variableName];
  if (!value) {
    throw new ConfigError(`Missing environment variable: ${variableName}`);
  }
  return value;
}

/** Chaîne complète : banques, rapprochement MyPixelle, catégorisation facultative, ajout. */
export async function syncToMyPixelle(
  context: AppContext,
  request: SyncRequest,
): Promise<PushSummary> {
  const { environment } = context;
  const client = new MyPixelleClient({
    baseUrl: requiredVariable(environment, "OWL_BANK_MYPIXELLE_URL"),
    token: requiredVariable(environment, "OWL_BANK_MYPIXELLE_TOKEN"),
    householdId: requiredVariable(environment, "OWL_BANK_MYPIXELLE_HOUSEHOLD"),
    ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
  });
  const operations = await readOperations(context, request);
  const wantsCategories = request.categorize ?? Boolean(environment.OWL_BANK_OPENROUTER_KEY);
  return pushToMyPixelle(client, operations, {
    apply: request.apply === true,
    ...(wantsCategories
      ? {
          openRouter: {
            apiKey: requiredVariable(environment, "OWL_BANK_OPENROUTER_KEY"),
            model: requiredVariable(environment, "OWL_BANK_OPENROUTER_MODEL"),
            ...(context.fetchImpl ? { fetchImpl: context.fetchImpl } : {}),
          },
        }
      : {}),
  });
}
