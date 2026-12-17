import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { ProviderError } from "../src/http.ts";
import { EnableBankingProvider } from "../src/providers/enable-banking.ts";
import { GoCardlessProvider } from "../src/providers/gocardless.ts";
import { collectOperations } from "../src/sync.ts";
import { fakeFetch } from "./helpers.ts";

const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();

// Opérations inventées : aucune donnée bancaire réelle.
const enablePages: Record<string, unknown> = {
  first: {
    transactions: [
      {
        status: "BOOK",
        entry_reference: "REF-A",
        transaction_amount: { amount: "45.20", currency: "EUR" },
        credit_debit_indicator: "DBIT",
        booking_date: "2026-12-10",
        value_date: "2026-12-10",
        remittance_information: ["CB  BOULANGERIE", "EXEMPLE"],
      },
      {
        status: "PDNG",
        transaction_amount: { amount: "9.99", currency: "EUR" },
        credit_debit_indicator: "DBIT",
        booking_date: "2026-12-11",
      },
    ],
    continuation_key: "page-2",
  },
  second: {
    transactions: [
      {
        status: "BOOK",
        transaction_id: "TX-B",
        transaction_amount: { amount: "2150", currency: "EUR" },
        credit_debit_indicator: "CRDT",
        booking_date: "2026-12-12",
        debtor: { name: "EMPLOYEUR EXEMPLE" },
      },
      {
        status: "BOOK",
        transaction_amount: { amount: "0.00", currency: "EUR" },
        credit_debit_indicator: "CRDT",
        booking_date: "2026-12-12",
      },
    ],
    continuation_key: null,
  },
};

function enableProvider() {
  const fake = fakeFetch((call) => {
    if (call.url.pathname === "/aspsps") {
      return { body: { aspsps: [{ name: "Banque Exemple", country: "FR" }] } };
    }
    if (call.url.pathname === "/auth") {
      return { body: { url: "https://bank.example/consent" } };
    }
    if (call.url.pathname === "/sessions") {
      return {
        body: {
          access: { valid_until: "2027-03-17T00:00:00Z" },
          accounts: [
            {
              uid: "uid-1",
              name: "Compte courant",
              currency: "EUR",
              account_id: { iban: "FR7630006000011234567890189" },
            },
          ],
        },
      };
    }
    if (call.url.pathname === "/accounts/uid-1/transactions") {
      return {
        body:
          call.url.searchParams.get("continuation_key") === "page-2"
            ? enablePages.second
            : enablePages.first,
      };
    }
    return { status: 404, body: { error: "unknown" } };
  });
  return {
    ...fake,
    provider: new EnableBankingProvider({
      applicationId: "app-1",
      privateKeyPem,
      fetchImpl: fake.fetchImpl,
    }),
  };
}

describe("Enable Banking", () => {
  it("reads booked operations across pages with signed cents", async () => {
    const { provider, calls } = enableProvider();
    const operations = await provider.listOperations("uid-1", {
      dateFrom: "2026-12-01",
      dateTo: "2026-12-17",
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[0]?.url.searchParams.get("date_from"), "2026-12-01");
    assert.ok(calls[0]?.headers.Authorization?.startsWith("Bearer ey"));
    assert.deepEqual(
      operations.map((operation) => [operation.amount, operation.label, operation.reference]),
      [
        [-4520, "CB BOULANGERIE EXEMPLE", "REF-A"],
        [215000, "EMPLOYEUR EXEMPLE", "TX-B"],
      ],
    );
    assert.equal(operations[0]?.provider, "enable-banking");
  });

  it("links a bank and refuses a callback from another request", async () => {
    const { provider, calls } = enableProvider();
    const start = await provider.startLink({
      institutionId: "Banque Exemple",
      country: "fr",
      redirectUrl: "https://cb.example/",
    });
    assert.equal(start.url, "https://bank.example/consent");
    assert.deepEqual((calls[0]?.body as { aspsp: unknown } | undefined)?.aspsp, {
      name: "Banque Exemple",
      country: "FR",
    });
    await assert.rejects(
      provider.completeLink({
        linkId: start.linkId,
        callbackUrl: "https://cb.example/?state=other&code=c",
      }),
      /does not belong/,
    );
    const result = await provider.completeLink({
      linkId: start.linkId,
      callbackUrl: `https://cb.example/?state=${start.linkId}&code=c`,
    });
    assert.deepEqual(result.accounts, [
      { accountId: "uid-1", name: "Compte courant", ibanMasked: "**** 0189", currency: "EUR" },
    ]);
  });

  it("turns an aggregator error into a ProviderError", async () => {
    const { provider } = enableProvider();
    await assert.rejects(
      provider.listOperations("unknown", { dateFrom: "2026-12-01" }),
      ProviderError,
    );
    await assert.rejects(
      provider.listOperations("uid-1", { dateFrom: "01/12/2026" }),
      /YYYY-MM-DD/,
    );
  });
});

describe("GoCardless", () => {
  it("gets one token, then reads booked operations only", async () => {
    const fake = fakeFetch((call) => {
      if (call.url.pathname === "/api/v2/token/new/") {
        return { body: { access: "access-token", access_expires: 86400, refresh: "r" } };
      }
      return {
        body: {
          transactions: {
            booked: [
              {
                transactionId: "GC-1",
                bookingDate: "2026-12-09",
                transactionAmount: { amount: "-15.00", currency: "EUR" },
                remittanceInformationUnstructured: "PAIEMENT CAFE EXEMPLE",
              },
              {
                internalTransactionId: "int-2",
                bookingDate: "2026-12-10",
                transactionAmount: { amount: "45.00", currency: "EUR" },
                debtorName: "AMI EXEMPLE",
              },
            ],
            pending: [
              {
                bookingDate: "2026-12-11",
                transactionAmount: { amount: "-3.00", currency: "EUR" },
              },
            ],
          },
        },
      };
    });
    const provider = new GoCardlessProvider({
      secretId: "id",
      secretKey: "key",
      fetchImpl: fake.fetchImpl,
    });
    const first = await provider.listOperations("acc-1", { dateFrom: "2026-12-01" });
    await provider.listOperations("acc-1", { dateFrom: "2026-12-01" });
    assert.equal(fake.calls.filter((call) => call.url.pathname === "/api/v2/token/new/").length, 1);
    assert.equal(fake.calls[1]?.headers.Authorization, "Bearer access-token");
    assert.deepEqual(
      first.map((operation) => [operation.amount, operation.label, operation.reference]),
      [
        [-1500, "PAIEMENT CAFE EXEMPLE", "GC-1"],
        [4500, "AMI EXEMPLE", "int-2"],
      ],
    );
  });
});

describe("collectOperations", () => {
  it("reads several accounts, removes duplicates and keeps the target", async () => {
    const { provider } = enableProvider();
    const operations = await collectOperations({
      accounts: [
        { accountId: "uid-1", name: "Banque Exemple", target: "mp-1" },
        { accountId: "uid-1", name: "Doublon" },
      ],
      defaultProvider: "enable-banking",
      providerFor: () => provider,
      dateFrom: "2026-12-01",
    });
    assert.equal(operations.length, 2);
    assert.deepEqual(
      operations.map((operation) => [operation.accountName, operation.target]),
      [
        ["Banque Exemple", "mp-1"],
        ["Banque Exemple", "mp-1"],
      ],
    );
  });
});
