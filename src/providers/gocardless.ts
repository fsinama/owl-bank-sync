// Adaptateur GoCardless Bank Account Data (ex-Nordigen) : jeton obtenu par secret_id et secret_key,
// accord par réquisition, opérations « booked » seulement. Montants déjà signés (négatif = sortie).
// GoCardless n'ouvre plus de nouveaux comptes depuis juillet 2025 : adaptateur gardé pour les comptes existants.
import { randomUUID } from "node:crypto";
import { requestJson } from "../http.ts";
import { operationId } from "../identity.ts";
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

export const GOCARDLESS_API = "https://bankaccountdata.gocardless.com";
const TOKEN_MARGIN_MS = 60_000;

export interface GoCardlessOptions {
  secretId: string;
  secretKey: string;
  fetchImpl?: FetchLike;
  baseUrl?: string;
  idNamespace?: string;
}

interface GoTransaction {
  transactionId?: string;
  internalTransactionId?: string;
  entryReference?: string;
  bookingDate?: string;
  valueDate?: string;
  transactionAmount: { amount: string; currency?: string };
  remittanceInformationUnstructured?: string;
  remittanceInformationUnstructuredArray?: string[];
  creditorName?: string;
  debtorName?: string;
}

export class GoCardlessProvider implements BankProvider {
  readonly name = "gocardless" as const;
  readonly #options: Required<Omit<GoCardlessOptions, "fetchImpl">> & { fetchImpl: FetchLike };
  #access: { token: string; expiresAt: number } | null = null;

  constructor(options: GoCardlessOptions) {
    if (!options.secretId || !options.secretKey) {
      throw new Error("GoCardless needs a secret id and a secret key");
    }
    this.#options = {
      baseUrl: GOCARDLESS_API,
      idNamespace: "owl-bank-sync",
      fetchImpl: globalThis.fetch,
      ...options,
    };
  }

  /** Jeton d'accès gardé en mémoire jusqu'à une minute avant son expiration. */
  async #token(): Promise<string> {
    if (this.#access !== null && this.#access.expiresAt > Date.now() + TOKEN_MARGIN_MS) {
      return this.#access.token;
    }
    const answer = await requestJson<{ access: string; access_expires: number }>(
      this.#options.fetchImpl,
      {
        method: "POST",
        url: `${this.#options.baseUrl}/api/v2/token/new/`,
        body: { secret_id: this.#options.secretId, secret_key: this.#options.secretKey },
      },
    );
    this.#access = { token: answer.access, expiresAt: Date.now() + answer.access_expires * 1000 };
    return answer.access;
  }

  async #call<Result>(
    method: "GET" | "POST",
    path: string,
    extra: { body?: unknown; query?: Record<string, string | undefined> } = {},
  ) {
    return requestJson<Result>(this.#options.fetchImpl, {
      method,
      url: `${this.#options.baseUrl}${path}`,
      token: await this.#token(),
      ...extra,
    });
  }

  async listInstitutions(country: string): Promise<Institution[]> {
    const answer = await this.#call<Array<{ id: string; name: string; countries?: string[] }>>(
      "GET",
      "/api/v2/institutions/",
      {
        query: { country: country.toLowerCase() },
      },
    );
    return answer.map((bank) => ({ id: bank.id, name: bank.name, country: country.toUpperCase() }));
  }

  async startLink(request: StartLinkRequest): Promise<LinkStart> {
    const agreement = await this.#call<{ id: string }>("POST", "/api/v2/agreements/enduser/", {
      body: {
        institution_id: request.institutionId,
        access_valid_for_days: request.validDays ?? 90,
        access_scope: ["details", "transactions"],
      },
    });
    const requisition = await this.#call<{ id: string; link: string }>(
      "POST",
      "/api/v2/requisitions/",
      {
        body: {
          redirect: request.redirectUrl,
          institution_id: request.institutionId,
          agreement: agreement.id,
          reference: randomUUID(),
          user_language: "FR",
        },
      },
    );
    return { url: requisition.link, linkId: requisition.id };
  }

  async completeLink(request: CompleteLinkRequest): Promise<LinkResult> {
    const requisition = await this.#call<{ accounts?: string[]; status?: string }>(
      "GET",
      `/api/v2/requisitions/${encodeURIComponent(request.linkId)}/`,
    );
    const accounts = [];
    for (const accountId of requisition.accounts ?? []) {
      const details = await this.#call<{
        account?: { iban?: string; name?: string; ownerName?: string; currency?: string };
      }>("GET", `/api/v2/accounts/${encodeURIComponent(accountId)}/details/`).catch(() => ({
        account: undefined,
      }));
      accounts.push({
        accountId,
        name: details.account?.name ?? null,
        ibanMasked: maskIban(details.account?.iban),
        currency: details.account?.currency ?? null,
      });
    }
    return { accounts, validUntil: null };
  }

  async listOperations(accountId: string, range: DateRange): Promise<BankOperation[]> {
    const answer = await this.#call<{ transactions?: { booked?: GoTransaction[] } }>(
      "GET",
      `/api/v2/accounts/${encodeURIComponent(accountId)}/transactions/`,
      {
        query: {
          date_from: assertIsoDate(range.dateFrom, "dateFrom"),
          date_to: assertIsoDate(range.dateTo ?? today(), "dateTo"),
        },
      },
    );
    const collected: BankOperation[] = [];
    // Les opérations « pending » sont ignorées : elles n'ont souvent pas encore d'identifiant stable.
    for (const transaction of answer.transactions?.booked ?? []) {
      const amount = toCents(transaction.transactionAmount.amount);
      const bookingDate = transaction.bookingDate ?? transaction.valueDate;
      if (amount === 0 || !bookingDate) {
        continue;
      }
      const remittance =
        transaction.remittanceInformationUnstructured ??
        transaction.remittanceInformationUnstructuredArray?.join(" ") ??
        "";
      const counterpart = amount < 0 ? transaction.creditorName : transaction.debtorName;
      const label = cleanLabel(remittance || counterpart, "Bank operation");
      const reference =
        transaction.transactionId ??
        transaction.entryReference ??
        transaction.internalTransactionId ??
        null;
      collected.push({
        id: operationId(
          this.#options.idNamespace,
          accountId,
          reference ?? `${bookingDate}|${amount}|${label}`,
        ),
        provider: this.name,
        accountId,
        bookingDate,
        valueDate: transaction.valueDate ?? null,
        amount,
        currency: transaction.transactionAmount.currency ?? "EUR",
        label,
        reference,
      });
    }
    return collected;
  }
}
