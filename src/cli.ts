// Ligne de commande : banques, accord bancaire, lecture des opérations, envoi à MyPixelle, serveur HTTP.
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  type AppContext,
  providerFactory,
  readOperations,
  resolveProviderName,
  syncToMyPixelle,
} from "./app.ts";
import { ConfigError, PROVIDER_NAMES } from "./config.ts";
import { ProviderError } from "./http.ts";
import { AmountError } from "./money.ts";
import { startServer } from "./server.ts";
import type { CollectedOperation } from "./sync.ts";

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Lit une ligne saisie (adresse de retour de l'accord bancaire). */
  prompt?: (question: string) => Promise<string>;
}

export const USAGE = `Usage: owl-bank-sync <command> [options]

Commands:
  providers                         list the supported aggregators
  institutions [--country FR]       list the banks of a country
  link <institution> [--country FR] [--redirect-url URL] [--valid-days 90]
                                    open a bank consent and print the linked accounts
  operations [--account ID]... [--days 7 | --from YYYY-MM-DD [--to YYYY-MM-DD]]
             [--format json|ndjson|csv]
                                    print booked operations in integer cents
  sync-mypixelle [--days 7] [--apply] [--no-categorize]
                                    match with MyPixelle and add the missing lines (dry run without --apply)
  serve [--port 8787] [--host 127.0.0.1]
                                    start the HTTP API

Common option: --provider enable-banking|gocardless (default: OWL_BANK_PROVIDER or enable-banking).
Exit codes: 0 ok, 1 usage or configuration, 2 aggregator error.`;

/** Neutralise une cellule CSV qu'un tableur prendrait pour une formule. */
function csvCell(value: string | number | null): string {
  let text = value === null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text) && typeof value === "string") {
    text = `'${text}`;
  }
  return /[",\n;]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function formatOperations(operations: CollectedOperation[], format: string): string {
  if (format === "ndjson") {
    return operations.map((operation) => JSON.stringify(operation)).join("\n");
  }
  if (format === "csv") {
    const columns = [
      "id",
      "provider",
      "accountId",
      "bookingDate",
      "valueDate",
      "amount",
      "currency",
      "label",
      "reference",
    ] as const;
    const rows = operations.map((operation) =>
      columns.map((column) => csvCell(operation[column])).join(","),
    );
    return [columns.join(","), ...rows].join("\n");
  }
  return JSON.stringify({ count: operations.length, operations }, null, 2);
}

function positiveInteger(text: string | undefined, optionName: string): number | undefined {
  if (text === undefined) {
    return undefined;
  }
  const value = Number(text);
  if (!Number.isInteger(value) || value < 1) {
    throw new ConfigError(`--${optionName} must be a positive integer`);
  }
  return value;
}

/** Lance une commande et rend le code de sortie. */
export async function runCli(argv: string[], context: AppContext, io: CliIo): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        provider: { type: "string" },
        country: { type: "string", default: "FR" },
        "redirect-url": { type: "string" },
        "valid-days": { type: "string" },
        account: { type: "string", multiple: true },
        days: { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        format: { type: "string", default: "json" },
        apply: { type: "boolean", default: false },
        "no-categorize": { type: "boolean", default: false },
        port: { type: "string", default: "8787" },
        host: { type: "string", default: "127.0.0.1" },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    io.stderr(`${(error as Error).message}\n\n${USAGE}\n`);
    return 1;
  }
  const { values, positionals } = parsed;
  const [command, argument] = positionals;
  if (values.help || command === undefined) {
    io.stdout(`${USAGE}\n`);
    return command === undefined && !values.help ? 1 : 0;
  }

  try {
    const providerName = resolveProviderName(context, values.provider);
    switch (command) {
      case "providers":
        io.stdout(`${PROVIDER_NAMES.join("\n")}\n`);
        return 0;
      case "institutions": {
        const banks = await providerFactory(context)(providerName).listInstitutions(
          String(values.country),
        );
        io.stdout(`${banks.map((bank) => `${bank.id}\t${bank.name}`).join("\n")}\n`);
        return 0;
      }
      case "link": {
        if (!argument) {
          throw new ConfigError("link needs the institution id (see the institutions command)");
        }
        const redirectUrl =
          (values["redirect-url"] as string | undefined) ??
          context.environment.OWL_BANK_REDIRECT_URL;
        if (!redirectUrl) {
          throw new ConfigError("Missing --redirect-url or OWL_BANK_REDIRECT_URL");
        }
        if (!io.prompt) {
          throw new ConfigError("link needs an interactive terminal");
        }
        const provider = providerFactory(context)(providerName);
        const validDays = positiveInteger(values["valid-days"] as string | undefined, "valid-days");
        const start = await provider.startLink({
          institutionId: argument,
          country: String(values.country),
          redirectUrl,
          ...(validDays ? { validDays } : {}),
        });
        io.stderr(`Open this address, sign in to your bank and accept:\n${start.url}\n\n`);
        const callbackUrl = (await io.prompt("Paste the full address of the return page: ")).trim();
        const result = await provider.completeLink({
          linkId: start.linkId,
          ...(callbackUrl ? { callbackUrl } : {}),
        });
        io.stdout(`${JSON.stringify({ provider: providerName, ...result }, null, 2)}\n`);
        return 0;
      }
      case "operations": {
        const format = String(values.format);
        if (!["json", "ndjson", "csv"].includes(format)) {
          throw new ConfigError("--format must be json, ndjson or csv");
        }
        const days = positiveInteger(values.days as string | undefined, "days");
        const accountIds = (values.account as string[] | undefined) ?? [];
        const operations = await readOperations(context, {
          provider: providerName,
          accounts: accountIds.map((accountId) => ({ accountId })),
          ...(days ? { days } : {}),
          ...(values.from ? { dateFrom: String(values.from) } : {}),
          ...(values.to ? { dateTo: String(values.to) } : {}),
        });
        io.stdout(`${formatOperations(operations, format)}\n`);
        return 0;
      }
      case "sync-mypixelle": {
        const days = positiveInteger(values.days as string | undefined, "days");
        const summary = await syncToMyPixelle(context, {
          provider: providerName,
          apply: values.apply === true,
          ...(values["no-categorize"] ? { categorize: false } : {}),
          ...(days ? { days } : {}),
        });
        io.stdout(`${JSON.stringify(summary, null, 2)}\n`);
        return 0;
      }
      case "serve": {
        const port = positiveInteger(String(values.port), "port") ?? 8787;
        startServer(context, port, String(values.host));
        io.stderr(`owl-bank-sync API listening on http://${String(values.host)}:${port}\n`);
        return 0;
      }
      default:
        io.stderr(`Unknown command: ${command}\n\n${USAGE}\n`);
        return 1;
    }
  } catch (error) {
    if (error instanceof ConfigError || error instanceof AmountError) {
      io.stderr(`${error.message}\n`);
      return 1;
    }
    if (error instanceof ProviderError) {
      io.stderr(`${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

/** Lecture d'une ligne au terminal, sur la sortie d'erreur pour laisser la sortie standard propre. */
export async function terminalPrompt(question: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try {
    return await reader.question(question);
  } finally {
    reader.close();
  }
}
