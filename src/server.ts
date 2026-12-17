// API HTTP sans dépendance (node:http), pensée pour un nœud « HTTP Request » de n8n.
// Jeton porteur obligatoire (OWL_BANK_API_TOKEN), corps limité à 64 Ko, écoute sur 127.0.0.1 par défaut.
import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  type AppContext,
  providerFactory,
  readOperations,
  resolveProviderName,
  syncToMyPixelle,
} from "./app.ts";
import { ConfigError, PROVIDER_NAMES, parseAccounts } from "./config.ts";
import { ProviderError } from "./http.ts";
import { AmountError } from "./money.ts";

const MAX_BODY_BYTES = 64 * 1024;

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

/** Compare deux jetons en temps constant. */
function sameToken(given: string, expected: string): boolean {
  const givenBuffer = Buffer.from(given);
  const expectedBuffer = Buffer.from(expected);
  return (
    givenBuffer.length === expectedBuffer.length && timingSafeEqual(givenBuffer, expectedBuffer)
  );
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) {
      throw new HttpError(413, "Body too large");
    }
    chunks.push(chunk as Buffer);
  }
  if (total === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "Body must be a JSON object");
  }
}

function optionalNumber(value: unknown, fieldName: string): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new HttpError(400, `${fieldName} must be a positive integer`);
  }
  return value;
}

function optionalText(value: unknown, fieldName: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || value.length > 2048) {
    throw new HttpError(400, `${fieldName} must be a string`);
  }
  return value;
}

function requiredText(value: unknown, fieldName: string): string {
  const text = optionalText(value, fieldName);
  if (!text) {
    throw new HttpError(400, `${fieldName} is required`);
  }
  return text;
}

/** Gestionnaire de requêtes, exposé pour les tests et pour l'intégrer dans un autre serveur. */
export function createHandler(context: AppContext) {
  const apiToken = context.environment.OWL_BANK_API_TOKEN;
  if (!apiToken || apiToken.length < 24) {
    throw new ConfigError(
      "OWL_BANK_API_TOKEN must be set (24 characters at least) to serve the API",
    );
  }
  const providerFor = providerFactory(context);

  return async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const target = new URL(request.url ?? "/", "http://localhost");
      const route = `${request.method} ${target.pathname}`;
      if (route === "GET /health") {
        sendJson(response, 200, { status: "ok" });
        return;
      }
      const authorization = request.headers.authorization ?? "";
      if (!authorization.startsWith("Bearer ") || !sameToken(authorization.slice(7), apiToken)) {
        throw new HttpError(401, "Missing or wrong bearer token");
      }
      switch (route) {
        case "GET /v1/providers":
          sendJson(response, 200, {
            providers: PROVIDER_NAMES,
            default: resolveProviderName(context),
          });
          return;
        case "GET /v1/institutions": {
          const provider = providerFor(
            resolveProviderName(context, target.searchParams.get("provider") ?? undefined),
          );
          const country = target.searchParams.get("country") ?? "FR";
          if (!/^[A-Za-z]{2}$/.test(country)) {
            throw new HttpError(400, "country must be a two-letter code");
          }
          sendJson(response, 200, { institutions: await provider.listInstitutions(country) });
          return;
        }
        case "POST /v1/links": {
          const body = await readBody(request);
          const provider = providerFor(resolveProviderName(context, body.provider));
          const redirectUrl =
            optionalText(body.redirectUrl, "redirectUrl") ??
            context.environment.OWL_BANK_REDIRECT_URL;
          if (!redirectUrl) {
            throw new HttpError(400, "redirectUrl is required (or set OWL_BANK_REDIRECT_URL)");
          }
          const validDays = optionalNumber(body.validDays, "validDays");
          sendJson(
            response,
            201,
            await provider.startLink({
              institutionId: requiredText(body.institutionId, "institutionId"),
              country: optionalText(body.country, "country") ?? "FR",
              redirectUrl,
              ...(validDays ? { validDays } : {}),
            }),
          );
          return;
        }
        case "POST /v1/links/complete": {
          const body = await readBody(request);
          const provider = providerFor(resolveProviderName(context, body.provider));
          const callbackUrl = optionalText(body.callbackUrl, "callbackUrl");
          sendJson(
            response,
            200,
            await provider.completeLink({
              linkId: requiredText(body.linkId, "linkId"),
              ...(callbackUrl ? { callbackUrl } : {}),
            }),
          );
          return;
        }
        case "POST /v1/operations": {
          const body = await readBody(request);
          const days = optionalNumber(body.days, "days");
          const dateFrom = optionalText(body.dateFrom, "dateFrom");
          const dateTo = optionalText(body.dateTo, "dateTo");
          const operations = await readOperations(context, {
            provider: resolveProviderName(context, body.provider),
            ...(body.accounts !== undefined ? { accounts: parseAccounts(body.accounts) } : {}),
            ...(days ? { days } : {}),
            ...(dateFrom ? { dateFrom } : {}),
            ...(dateTo ? { dateTo } : {}),
          });
          sendJson(response, 200, { count: operations.length, operations });
          return;
        }
        case "POST /v1/sync/mypixelle": {
          const body = await readBody(request);
          const days = optionalNumber(body.days, "days");
          sendJson(
            response,
            200,
            await syncToMyPixelle(context, {
              apply: body.apply === true,
              ...(typeof body.categorize === "boolean" ? { categorize: body.categorize } : {}),
              ...(days ? { days } : {}),
            }),
          );
          return;
        }
        default:
          throw new HttpError(404, "Not found");
      }
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
      } else if (error instanceof ConfigError || error instanceof AmountError) {
        sendJson(response, 400, { error: error.message });
      } else if (error instanceof ProviderError) {
        sendJson(response, 502, { error: error.message, upstreamStatus: error.status });
      } else {
        // Détail gardé hors de la réponse : il pourrait contenir une donnée bancaire.
        sendJson(response, 500, { error: "Internal error" });
      }
    }
  };
}

export function startServer(context: AppContext, port: number, host = "127.0.0.1"): Server {
  const server = createServer(createHandler(context));
  server.listen(port, host);
  return server;
}
