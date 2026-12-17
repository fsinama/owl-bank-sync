// Adaptateur Enable Banking : jeton JWT RS256 signé par l'application, accord par /auth puis /sessions,
// opérations paginées par continuation_key. Montants positifs, sens donné par credit_debit_indicator.
import { randomUUID } from "node:crypto";
import { requestJson } from "../http.ts";
import { operationId } from "../identity.ts";
import { signRs256Jwt } from "../jwt.ts";
import { maskIban } from "../mask.ts";
import { toCents } from "../money.ts";
import type {
  BankOperation,
  BankProvider,
  CompleteLinkRequest,
  DateRange,
  FetchLike,
  Institution,
  LinkResult,
  LinkStart,
  StartLinkRequest,
} from "../types.ts";
import { assertIsoDate, cleanLabel, today } from "./shared.ts";

export const ENABLE_BANKING_API = "https://api.enablebanking.com";
const TOKEN_LIFETIME_SECONDS = 3600;
const MAX_PAGES = 50;
const DAY_MS = 86_400_000;

export interface EnableBankingOptions {
  applicationId: string;
  privateKeyPem: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  /** Espace de noms des identifiants d'opération ; « envidan » garde les ids du workflow n8n. */
  idNamespace?: string;
}

interface EnableTransaction {
  status?: string;
  entry_reference?: string | null;
  transaction_id?: string | null;
  transaction_amount: { amount: string; currency?: string };
  credit_debit_indicator?: "CRDT" | "DBIT";
  booking_date?: string | null;
  value_date?: string | null;
  transaction_date?: string | null;
  remittance_information?: string[] | null;
  creditor?: { name?: string | null } | null;
  debtor?: { name?: string | null } | null;
}

interface EnableSession {
  access?: { valid_until?: string };
  accounts?: Array<{
    uid: string;
    name?: string | null;
    currency?: string | null;
    account_id?: { iban?: string | null } | null;
  }>;
}

export class EnableBankingProvider implements BankProvider {
  readonly name = "enable-banking" as const;
  readonly #options: Required<Omit<EnableBankingOptions, "fetchImpl">> & { fetchImpl: FetchLike };

  constructor(options: EnableBankingOptions) {
    if (!options.applicationId || !options.privateKeyPem) {
      throw new Error("Enable Banking needs an application id and a private key");
    }
    this.#options = {
      baseUrl: ENABLE_BANKING_API,
      idNamespace: "owl-bank-sync",
      fetchImpl: globalThis.fetch,
      ...options,
    };
  }

  /** Jeton d'une heure, signé à chaque appel : aucun jeton n'est gardé en mémoire. */
  #token(): string {
    const nowSeconds = Math.floor(Date.now() / 1000);
    return signRs256Jwt(
      { kid: this.#options.applicationId },
      {
        iss: "enablebanking.com",
        aud: "api.enablebanking.com",
        iat: nowSeconds,
        exp: nowSeconds + TOKEN_LIFETIME_SECONDS,
      },
      this.#options.privateKeyPem,
    );
  }

  #call<Result>(
    method: "GET" | "POST",
    path: string,
    extra: { body?: unknown; query?: Record<string, string | undefined> } = {},
  ) {
    return requestJson<Result>(this.#options.fetchImpl, {
      method,
      url: `${this.#options.baseUrl}${path}`,
      token: this.#token(),
      ...extra,
    });
  }

  async listInstitutions(country: string): Promise<Institution[]> {
    const answer = await this.#call<{ aspsps?: Array<{ name: string; country: string }> }>(
      "GET",
      "/aspsps",
      {
        query: { country: country.toUpperCase() },
      },
    );
    // Enable Banking désigne une banque par son nom exact et son pays.
    return (answer.aspsps ?? []).map((bank) => ({
      id: bank.name,
      name: bank.name,
      country: bank.country,
    }));
  }

  async startLink(request: StartLinkRequest): Promise<LinkStart> {
    const linkId = randomUUID();
    const validUntil = new Date(Date.now() + (request.validDays ?? 90) * DAY_MS).toISOString();
    const answer = await this.#call<{ url: string }>("POST", "/auth", {
      body: {
        access: { valid_until: validUntil },
        aspsp: { name: request.institutionId, country: request.country.toUpperCase() },
        state: linkId,
        redirect_url: request.redirectUrl,
        psu_type: "personal",
      },
    });
    return { url: answer.url, linkId };
  }

  async completeLink(request: CompleteLinkRequest): Promise<LinkResult> {
    if (!request.callbackUrl) {
      throw new Error("Enable Banking needs the full callback URL to finish the link");
    }
    const callback = new URL(request.callbackUrl);
    // Le paramètre state protège contre une page de retour qui ne vient pas de cette demande.
    if (callback.searchParams.get("state") !== request.linkId) {
      throw new Error("The callback URL does not belong to this link request");
    }
    const code = callback.searchParams.get("code");
    if (!code) {
      throw new Error("The callback URL has no code: the bank consent was not given");
    }
    const session = await this.#call<EnableSession>("POST", "/sessions", { body: { code } });
    return {
      validUntil: session.access?.valid_until ?? null,
      accounts: (session.accounts ?? []).map((account) => ({
        accountId: account.uid,
        name: account.name ?? null,
        ibanMasked: maskIban(account.account_id?.iban),
        currency: account.currency ?? null,
      })),
    };
  }

  async listOperations(accountId: string, range: DateRange): Promise<BankOperation[]> {
    const query: Record<string, string | undefined> = {
      date_from: assertIsoDate(range.dateFrom, "dateFrom"),
      date_to: assertIsoDate(range.dateTo ?? today(), "dateTo"),
    };
    const collected: BankOperation[] = [];
    let pageCount = 0;
    let continuation: string | null = null;
    do {
      const answer: { transactions?: EnableTransaction[]; continuation_key?: string | null } =
        await this.#call("GET", `/accounts/${encodeURIComponent(accountId)}/transactions`, {
          query: { ...query, continuation_key: continuation ?? undefined },
        });
      for (const transaction of answer.transactions ?? []) {
        const operation = this.#normalize(accountId, transaction);
        if (operation !== null) {
          collected.push(operation);
        }
      }
      continuation = answer.continuation_key ?? null;
      pageCount += 1;
    } while (continuation !== null && pageCount < MAX_PAGES);
    return collected;
  }

  #normalize(accountId: string, transaction: EnableTransaction): BankOperation | null {
    // Seules les opérations comptabilisées entrent : une opération en attente peut encore changer.
    if (transaction.status !== undefined && transaction.status !== "BOOK") {
      return null;
    }
    const absolute = Math.abs(toCents(transaction.transaction_amount.amount));
    const bookingDate =
      transaction.booking_date ?? transaction.value_date ?? transaction.transaction_date;
    if (absolute === 0 || !bookingDate) {
      return null;
    }
    const isDebit = transaction.credit_debit_indicator === "DBIT";
    const amount = isDebit ? -absolute : absolute;
    const remittance = Array.isArray(transaction.remittance_information)
      ? transaction.remittance_information.join(" ")
      : "";
    const counterpart = isDebit ? transaction.creditor?.name : transaction.debtor?.name;
    const label = cleanLabel(remittance || counterpart, "Bank operation");
    const reference = transaction.entry_reference ?? transaction.transaction_id ?? null;
    return {
      id: operationId(
        this.#options.idNamespace,
        accountId,
        reference ?? `${bookingDate}|${amount}|${label}`,
      ),
      provider: this.name,
      accountId,
      bookingDate,
      valueDate: transaction.value_date ?? null,
      amount,
      currency: transaction.transaction_amount.currency ?? "EUR",
      label,
      reference,
    };
  }
}
