import assert from "node:assert/strict";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, it } from "node:test";
import { buildCategorizeRequest, readCategorizeAnswer } from "../src/categorize.ts";
import { parseAccounts } from "../src/config.ts";
import { operationId, stableUuid } from "../src/identity.ts";
import { signRs256Jwt } from "../src/jwt.ts";
import { maskIban, maskLabel } from "../src/mask.ts";
import { AmountError, toCents } from "../src/money.ts";
import { lookbackStart } from "../src/sync.ts";

describe("toCents", () => {
  it("converts bank amounts to signed integer cents", () => {
    assert.equal(toCents("12.5"), 1250);
    assert.equal(toCents("-1234.56"), -123456);
    assert.equal(toCents("0,99"), 99);
    assert.equal(toCents("+3"), 300);
    assert.equal(toCents("0.10"), 10);
  });

  it("refuses what it cannot read exactly", () => {
    for (const unreadable of ["1.234", "1 234,56", "12.5.1", "abc", ""]) {
      assert.throws(() => toCents(unreadable), AmountError);
    }
  });
});

describe("stable identifiers", () => {
  it("gives the same v4-shaped UUID for the same source", () => {
    const first = stableUuid("envidan|acc-1|REF-1");
    assert.equal(first, stableUuid("envidan|acc-1|REF-1"));
    assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.notEqual(first, stableUuid("envidan|acc-1|REF-2"));
  });

  it("keeps the ids of the Envidan n8n workflow with the envidan namespace", () => {
    assert.equal(operationId("envidan", "acc-1", "REF-1"), stableUuid("envidan|acc-1|REF-1"));
  });
});

describe("masking", () => {
  it("masks IBANs and long digit runs in labels", () => {
    assert.equal(maskLabel("VIR FR76 3000 6000 0112 3456 7890 189 LOYER"), "VIR **** LOYER");
    assert.equal(maskLabel("CB CARTE 4970 1234 5678 COFFEE"), "CB CARTE **** COFFEE");
    assert.equal(maskLabel("PRLV EDF 2026"), "PRLV EDF 2026");
  });

  it("keeps only the last four IBAN characters", () => {
    assert.equal(maskIban("FR76 3000 6000 0112 3456 7890 189"), "**** 0189");
    assert.equal(maskIban(null), null);
  });
});

describe("JWT RS256", () => {
  it("produces a token the public key verifies", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const token = signRs256Jwt(
      { kid: "app-1" },
      { iss: "x" },
      privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    );
    const [header, payload, signature] = token.split(".");
    assert.deepEqual(JSON.parse(Buffer.from(header ?? "", "base64url").toString()), {
      typ: "JWT",
      alg: "RS256",
      kid: "app-1",
    });
    assert.deepEqual(JSON.parse(Buffer.from(payload ?? "", "base64url").toString()), { iss: "x" });
    const verified = createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature ?? "", "base64url"));
    assert.equal(verified, true);
  });
});

describe("categorization request", () => {
  it("sends only masked labels and directions, with zero retention", () => {
    const request = buildCategorizeRequest(
      [{ label: "CB 4970 1234 5678 BOULANGERIE EXEMPLE", amount: -450 }],
      [{ slug: "courses", name: "Courses" }],
      "example/model:free",
    );
    assert.deepEqual(request.provider, { zdr: true, data_collection: "deny" });
    const userContent = request.messages[1]?.content ?? "";
    assert.ok(!userContent.includes("4970"));
    assert.ok(!userContent.includes("450"));
    assert.ok(userContent.includes('"direction":"out"'));
  });

  it("drops slugs outside the household list and survives garbage", () => {
    const answer = {
      choices: [
        {
          message: {
            content: '{"categories":[{"index":0,"slug":"courses"},{"index":1,"slug":"pirate"}]}',
          },
        },
      ],
    };
    assert.deepEqual([...readCategorizeAnswer(answer, ["courses"])], [[0, "courses"]]);
    assert.equal(
      readCategorizeAnswer({ choices: [{ message: { content: "not json" } }] }, ["courses"]).size,
      0,
    );
  });
});

describe("configuration", () => {
  it("validates tracked accounts", () => {
    assert.deepEqual(
      parseAccounts([{ accountId: "a", provider: "gocardless", name: "Bank", target: "t" }]),
      [{ accountId: "a", provider: "gocardless", name: "Bank", target: "t" }],
    );
    assert.throws(() => parseAccounts([{ provider: "gocardless" }]), /accountId/);
    assert.throws(() => parseAccounts([{ accountId: "a", provider: "plaid" }]), /provider/);
    assert.throws(() => parseAccounts({}), /array/);
  });

  it("bounds the lookback window", () => {
    const fixedNow = Date.parse("2026-12-17T12:00:00Z");
    assert.equal(lookbackStart(7, fixedNow), "2026-12-10");
    assert.equal(lookbackStart(0, fixedNow), "2026-12-16");
    assert.equal(lookbackStart(100_000, fixedNow), lookbackStart(730, fixedNow));
  });
});
