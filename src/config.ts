// Lecture de la configuration : tout vient des variables d'environnement, citées ici par leur nom seul.
import { readFileSync } from "node:fs";
import { EnableBankingProvider } from "./providers/enable-banking.ts";
import { GoCardlessProvider } from "./providers/gocardless.ts";
import type { BankProvider, FetchLike, ProviderName, TrackedAccount } from "./types.ts";

export const PROVIDER_NAMES: readonly ProviderName[] = ["enable-banking", "gocardless"];

export type Environment = Record<string, string | undefined>;

export class ConfigError extends Error {
  override name = "ConfigError";
}

function required(environment: Environment, variableName: string): string {
  const value = environment[variableName];
  if (value === undefined || value.trim() === "") {
    throw new ConfigError(`Missing environment variable: ${variableName}`);
  }
  return value;
}

export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === "string" && (PROVIDER_NAMES as readonly string[]).includes(value);
}

/** Agrégateur par défaut : OWL_BANK_PROVIDER, sinon Enable Banking. */
export function defaultProviderName(environment: Environment): ProviderName {
  const chosen = environment.OWL_BANK_PROVIDER ?? "enable-banking";
  if (!isProviderName(chosen)) {
    throw new ConfigError(`OWL_BANK_PROVIDER must be one of: ${PROVIDER_NAMES.join(", ")}`);
  }
  return chosen;
}

/** Construit l'adaptateur demandé à partir de ses variables d'environnement. */
export function createProvider(
  name: ProviderName,
  environment: Environment,
  fetchImpl?: FetchLike,
): BankProvider {
  const idNamespace = environment.OWL_BANK_ID_NAMESPACE || "owl-bank-sync";
  if (name === "enable-banking") {
    const keyFile = environment.OWL_BANK_EB_PRIVATE_KEY_FILE;
    const privateKeyPem = keyFile
      ? readFileSync(keyFile, "utf8")
      : required(environment, "OWL_BANK_EB_PRIVATE_KEY").replace(/\\n/g, "\n");
    return new EnableBankingProvider({
      applicationId: required(environment, "OWL_BANK_EB_APP_ID"),
      privateKeyPem,
      idNamespace,
      ...(fetchImpl ? { fetchImpl } : {}),
    });
  }
  return new GoCardlessProvider({
    secretId: required(environment, "OWL_BANK_GC_SECRET_ID"),
    secretKey: required(environment, "OWL_BANK_GC_SECRET_KEY"),
    idNamespace,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

/** Comptes suivis, lus dans OWL_BANK_ACCOUNTS (tableau JSON). */
export function trackedAccounts(environment: Environment): TrackedAccount[] {
  const raw = environment.OWL_BANK_ACCOUNTS;
  if (raw === undefined || raw.trim() === "") {
    return [];
  }
  return parseAccounts(JSON.parse(raw));
}

/** Valide une liste de comptes venue d'une variable ou d'une requête HTTP. */
export function parseAccounts(input: unknown): TrackedAccount[] {
  if (!Array.isArray(input)) {
    throw new ConfigError("accounts must be a JSON array");
  }
  return input.map((entry, position) => {
    if (
      typeof entry !== "object" ||
      entry === null ||
      typeof entry.accountId !== "string" ||
      entry.accountId === ""
    ) {
      throw new ConfigError(`accounts[${position}].accountId is required`);
    }
    if (entry.provider !== undefined && !isProviderName(entry.provider)) {
      throw new ConfigError(`accounts[${position}].provider is unknown`);
    }
    return {
      accountId: entry.accountId,
      ...(entry.provider ? { provider: entry.provider } : {}),
      ...(typeof entry.name === "string" ? { name: entry.name } : {}),
      ...(typeof entry.target === "string" ? { target: entry.target } : {}),
    };
  });
}
