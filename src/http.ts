// Appels HTTP JSON vers les agrégateurs, avec délai maximal et erreurs sans fuite de secret.
import type { FetchLike } from "./types.ts";

export class ProviderError extends Error {
  override name = "ProviderError";
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export interface JsonRequest {
  method: "GET" | "POST";
  url: string;
  token?: string;
  body?: unknown;
  query?: Record<string, string | undefined>;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const ERROR_EXCERPT_LENGTH = 300;

/** Envoie une requête et rend le JSON de la réponse ; une réponse en erreur lève ProviderError. */
export async function requestJson<Result>(
  fetchImpl: FetchLike,
  request: JsonRequest,
): Promise<Result> {
  const target = new URL(request.url);
  for (const [paramName, paramValue] of Object.entries(request.query ?? {})) {
    if (paramValue !== undefined) {
      target.searchParams.set(paramName, paramValue);
    }
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (request.token) {
    headers.Authorization = `Bearer ${request.token}`;
  }
  if (request.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  const response = await fetchImpl(target.toString(), {
    method: request.method,
    headers,
    body: request.body === undefined ? undefined : JSON.stringify(request.body),
    signal: AbortSignal.timeout(request.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  });
  const responseText = await response.text();
  if (!response.ok) {
    // Seul un extrait de la réponse est gardé : le chemin et le statut suffisent à diagnostiquer.
    throw new ProviderError(
      `${request.method} ${target.pathname} answered ${response.status}: ${responseText.slice(0, ERROR_EXCERPT_LENGTH)}`,
      response.status,
    );
  }
  return (responseText === "" ? {} : JSON.parse(responseText)) as Result;
}
