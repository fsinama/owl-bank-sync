// Destination MyPixelle : rapproche les opérations avec match-statement-rows, puis ajoute les absentes
// avec add-lines. Essai (dryRun) par défaut : rien n'est écrit tant que `apply` n'est pas vrai.
import { type Category, categorize } from "../categorize.ts";
import type { CollectedOperation } from "../sync.ts";
import type { FetchLike } from "../types.ts";

const MATCH_BATCH = 100;
const ADD_BATCH = 50;
const PROTOCOL_VERSION = "2025-06-18";

export interface MyPixelleOptions {
  baseUrl: string;
  token: string;
  householdId: string;
  fetchImpl?: FetchLike;
}

export interface PushOptions {
  apply?: boolean;
  /** Clé et modèle OpenRouter ; sans eux, les lignes arrivent sans catégorie. */
  openRouter?: { apiKey: string; model: string; fetchImpl?: FetchLike };
  /** Texte ajouté en note de chaque ligne. */
  notePrefix?: string;
}

export interface PushSummary {
  dryRun: boolean;
  read: number;
  suggestions: Record<string, number>;
  created: number;
  unchanged: number;
  categorized: number;
}

/** Client JSON-RPC minimal du serveur MCP de MyPixelle (réponse JSON ou flux SSE). */
export class MyPixelleClient {
  readonly #options: MyPixelleOptions & { fetchImpl: FetchLike };
  #requestId = 0;

  constructor(options: MyPixelleOptions) {
    this.#options = { fetchImpl: globalThis.fetch, ...options };
  }

  async callTool<Result>(
    toolName: string,
    toolArguments: Record<string, unknown>,
  ): Promise<Result> {
    this.#requestId += 1;
    const response = await this.#options.fetchImpl(
      `${this.#options.baseUrl.replace(/\/$/, "")}/api/mcp`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.#options.token}`,
          "X-Household-Id": this.#options.householdId,
          Accept: "application/json, text/event-stream",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": PROTOCOL_VERSION,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: this.#requestId,
          method: "tools/call",
          params: { name: toolName, arguments: toolArguments },
        }),
        signal: AbortSignal.timeout(60_000),
      },
    );
    const bodyText = await response.text();
    if (!response.ok) {
      throw new Error(`${toolName} answered HTTP ${response.status}`);
    }
    const rpc = JSON.parse(lastJsonPayload(bodyText)) as {
      error?: { message: string };
      result?: { isError?: boolean; content?: Array<{ text?: string }> };
    };
    if (rpc.error) {
      throw new Error(`${toolName} failed: ${rpc.error.message}`);
    }
    const toolText = rpc.result?.content?.[0]?.text ?? "";
    if (rpc.result?.isError) {
      throw new Error(`${toolName} refused the request: ${toolText.slice(0, 300)}`);
    }
    return JSON.parse(toolText) as Result;
  }
}

/** Dans un flux SSE, garde la dernière ligne « data: » ; sinon rend le texte tel quel. */
function lastJsonPayload(bodyText: string): string {
  const dataLines = bodyText
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim());
  return dataLines.length > 0 ? (dataLines[dataLines.length - 1] ?? "") : bodyText;
}

/** Envoie les opérations lues à MyPixelle et rend un résumé sans libellé ni montant. */
export async function pushToMyPixelle(
  client: MyPixelleClient,
  operations: readonly CollectedOperation[],
  options: PushOptions = {},
): Promise<PushSummary> {
  const dryRun = options.apply !== true;
  const suggestions: Record<string, number> = {};
  const missing: CollectedOperation[] = [];

  // 1. Rapprochement, compte par compte, en lots de 100 (limite de l'outil).
  const byTarget = new Map<string, CollectedOperation[]>();
  for (const operation of operations) {
    const key = operation.target ?? "";
    byTarget.set(key, [...(byTarget.get(key) ?? []), operation]);
  }
  for (const [target, group] of byTarget) {
    for (let start = 0; start < group.length; start += MATCH_BATCH) {
      const batch = group.slice(start, start + MATCH_BATCH);
      const rows = batch.map((operation) => ({
        date: operation.bookingDate,
        label: operation.label,
        amount: operation.amount,
        ...(target === "" ? {} : { accountId: target }),
      }));
      const matches = await client.callTool<Array<{ index: number; suggestion: string }>>(
        "match-statement-rows",
        { rows },
      );
      for (const match of matches) {
        suggestions[match.suggestion] = (suggestions[match.suggestion] ?? 0) + 1;
        const matched = batch[match.index];
        if (match.suggestion === "create" && matched !== undefined) {
          missing.push(matched);
        }
      }
    }
  }

  // 2. Catégorisation facultative des seules opérations absentes.
  let slugByIndex = new Map<number, string>();
  if (options.openRouter && missing.length > 0) {
    const categories = await client.callTool<Category[]>("list-categories", {});
    slugByIndex = await categorize(missing, categories, options.openRouter);
  }

  // 3. Ajout, cochées, en lots de 50. L'identifiant stable empêche tout doublon à la relance.
  const lines = missing.map((operation, index) => {
    const slug = slugByIndex.get(index);
    return {
      id: operation.id,
      month: operation.bookingDate.slice(0, 7),
      day: Number(operation.bookingDate.slice(8, 10)),
      label: operation.label,
      amount: Math.abs(operation.amount),
      type: operation.amount < 0 ? "debit" : "income",
      settled: true,
      settledOn: operation.bookingDate,
      notes: `${options.notePrefix ?? "Imported by owl-bank-sync"}${operation.accountName ? ` from ${operation.accountName}` : ""}`,
      ...(operation.target ? { accountId: operation.target } : {}),
      ...(slug ? { categories: [slug] } : {}),
    };
  });
  let created = 0;
  let unchanged = 0;
  for (let start = 0; start < lines.length; start += ADD_BATCH) {
    const result = await client.callTool<{ created?: number; unchanged?: number }>("add-lines", {
      lines: lines.slice(start, start + ADD_BATCH),
      dryRun,
    });
    created += result.created ?? 0;
    unchanged += result.unchanged ?? 0;
  }
  return {
    dryRun,
    read: operations.length,
    suggestions,
    created,
    unchanged,
    categorized: slugByIndex.size,
  };
}
