import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { runCli } from "../src/cli.ts";
import { createHandler } from "../src/server.ts";
import { MyPixelleClient, pushToMyPixelle } from "../src/sinks/mypixelle.ts";
import type { CollectedOperation } from "../src/sync.ts";
import type { BankOperation, BankProvider } from "../src/types.ts";
import { fakeFetch } from "./helpers.ts";

const API_TOKEN = "test-token-0123456789abcdef";

// Agrégateur factice : deux opérations inventées, dont une au libellé piégé pour un tableur.
const fakeOperations: BankOperation[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    provider: "enable-banking",
    accountId: "uid-1",
    bookingDate: "2026-12-10",
    valueDate: null,
    amount: -4520,
    currency: "EUR",
    label: "=HYPERLINK(EXEMPLE)",
    reference: "REF-A",
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    provider: "enable-banking",
    accountId: "uid-1",
    bookingDate: "2026-12-12",
    valueDate: null,
    amount: 215000,
    currency: "EUR",
    label: "VIREMENT EMPLOYEUR EXEMPLE",
    reference: "TX-B",
  },
];

const fakeProvider: BankProvider = {
  name: "enable-banking",
  listInstitutions: async () => [{ id: "Banque Exemple", name: "Banque Exemple", country: "FR" }],
  startLink: async () => ({ url: "https://bank.example/consent", linkId: "link-1" }),
  completeLink: async () => ({ accounts: [], validUntil: null }),
  listOperations: async () => fakeOperations,
};

const environment = {
  OWL_BANK_API_TOKEN: API_TOKEN,
  OWL_BANK_ACCOUNTS: JSON.stringify([{ accountId: "uid-1", name: "Banque Exemple" }]),
};

describe("HTTP API", () => {
  let server: Server;
  let baseUrl = "";

  before(async () => {
    server = createServer(createHandler({ environment, providerFor: () => fakeProvider }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => server.close());

  const call = (path: string, init: RequestInit = {}, token: string | null = API_TOKEN) =>
    fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
    });

  it("answers the health check without a token", async () => {
    assert.equal((await call("/health", {}, null)).status, 200);
  });

  it("refuses a missing or wrong token", async () => {
    assert.equal((await call("/v1/providers", {}, null)).status, 401);
    assert.equal((await call("/v1/providers", {}, "wrong-token-0123456789abcdef")).status, 401);
  });

  it("returns the operations of the tracked accounts", async () => {
    const response = await call("/v1/operations", {
      method: "POST",
      body: JSON.stringify({ days: 7 }),
    });
    assert.equal(response.status, 200);
    const payload = (await response.json()) as {
      count: number;
      operations: Array<{ amount: number; accountName: string }>;
    };
    assert.equal(payload.count, 2);
    assert.equal(payload.operations[0]?.accountName, "Banque Exemple");
  });

  it("validates input and caps the body size", async () => {
    assert.equal(
      (await call("/v1/operations", { method: "POST", body: JSON.stringify({ days: -1 }) })).status,
      400,
    );
    assert.equal((await call("/v1/operations", { method: "POST", body: "[1]" })).status, 400);
    assert.equal(
      (await call("/v1/operations", { method: "POST", body: JSON.stringify({ accounts: [{}] }) }))
        .status,
      400,
    );
    assert.equal(
      (
        await call("/v1/links", {
          method: "POST",
          body: JSON.stringify({ filler: "x".repeat(70_000) }),
        })
      ).status,
      413,
    );
    assert.equal((await call("/v1/unknown")).status, 404);
    assert.equal((await call("/v1/institutions?country=FRA")).status, 400);
  });

  it("starts a bank link", async () => {
    const response = await call("/v1/links", {
      method: "POST",
      body: JSON.stringify({ institutionId: "Banque Exemple", redirectUrl: "https://cb.example/" }),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), {
      url: "https://bank.example/consent",
      linkId: "link-1",
    });
  });

  it("will not start without a long enough token", () => {
    assert.throws(
      () => createHandler({ environment: { OWL_BANK_API_TOKEN: "short" } }),
      /OWL_BANK_API_TOKEN/,
    );
  });
});

describe("command line", () => {
  const capture = () => {
    const output = { stdout: "", stderr: "" };
    return {
      output,
      io: {
        stdout: (text: string) => {
          output.stdout += text;
        },
        stderr: (text: string) => {
          output.stderr += text;
        },
      },
    };
  };

  it("prints CSV with spreadsheet formulas neutralised", async () => {
    const { output, io } = capture();
    const code = await runCli(
      ["operations", "--format", "csv"],
      { environment, providerFor: () => fakeProvider },
      io,
    );
    assert.equal(code, 0);
    const lines = output.stdout.trim().split("\n");
    assert.equal(
      lines[0],
      "id,provider,accountId,bookingDate,valueDate,amount,currency,label,reference",
    );
    assert.ok(lines[1]?.includes(",-4520,EUR,'=HYPERLINK(EXEMPLE),REF-A"));
  });

  it("exits 1 on a configuration problem", async () => {
    const { output, io } = capture();
    assert.equal(
      await runCli(["operations"], { environment: {}, providerFor: () => fakeProvider }, io),
      1,
    );
    assert.match(output.stderr, /OWL_BANK_ACCOUNTS/);
    assert.equal(
      await runCli(["operations", "--provider", "plaid"], { environment }, capture().io),
      1,
    );
    assert.equal(await runCli(["nothing"], { environment }, capture().io), 1);
  });
});

describe("MyPixelle destination", () => {
  const collected: CollectedOperation[] = fakeOperations.map((operation) => ({
    ...operation,
    accountName: "Banque Exemple",
    target: "mp-1",
  }));

  function fakeMcp() {
    return fakeFetch((call) => {
      if (call.url.hostname === "openrouter.ai") {
        return {
          body: {
            choices: [{ message: { content: '{"categories":[{"index":0,"slug":"courses"}]}' } }],
          },
        };
      }
      const params = (call.body as { params: { name: string; arguments: Record<string, unknown> } })
        .params;
      const reply = (result: unknown) => ({
        result: { content: [{ type: "text", text: JSON.stringify(result) }] },
      });
      if (params.name === "match-statement-rows") {
        // Réponse en flux SSE, comme peut le faire le serveur MCP.
        const payload = reply([
          { index: 0, suggestion: "create" },
          { index: 1, suggestion: "ignore" },
        ]);
        return {
          body: `event: message\ndata: ${JSON.stringify(payload)}\n\n`,
          contentType: "text/event-stream",
        };
      }
      if (params.name === "list-categories") {
        return { body: reply([{ slug: "courses", name: "Courses" }]) };
      }
      if (params.name === "add-lines") {
        return {
          body: reply({ created: (params.arguments.lines as unknown[]).length, unchanged: 0 }),
        };
      }
      return { status: 404, body: {} };
    });
  }

  it("adds only the missing operations, as a dry run by default", async () => {
    const fake = fakeMcp();
    const client = new MyPixelleClient({
      baseUrl: "https://mp.example",
      token: "t",
      householdId: "h",
      fetchImpl: fake.fetchImpl,
    });
    const summary = await pushToMyPixelle(client, collected, {
      openRouter: { apiKey: "k", model: "m:free", fetchImpl: fake.fetchImpl },
    });
    assert.deepEqual(summary, {
      dryRun: true,
      read: 2,
      suggestions: { create: 1, ignore: 1 },
      created: 1,
      unchanged: 0,
      categorized: 1,
    });
    const addCall = fake.calls.find(
      (call) => (call.body as { params?: { name: string } }).params?.name === "add-lines",
    );
    assert.ok(addCall);
    const addArguments = (
      addCall.body as {
        params: { arguments: { dryRun: boolean; lines: Array<Record<string, unknown>> } };
      }
    ).params.arguments;
    assert.equal(addArguments.dryRun, true);
    assert.deepEqual(addArguments.lines[0], {
      id: "11111111-1111-4111-8111-111111111111",
      month: "2026-12",
      day: 10,
      label: "=HYPERLINK(EXEMPLE)",
      amount: 4520,
      type: "debit",
      settled: true,
      settledOn: "2026-12-10",
      notes: "Imported by owl-bank-sync from Banque Exemple",
      accountId: "mp-1",
      categories: ["courses"],
    });
    assert.equal(addCall.headers["X-Household-Id"], "h");
  });
});
