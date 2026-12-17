<p align="center"><img src="docs/banner.svg" alt="owl-bank-sync" width="100%"></p>

# owl-bank-sync

[![CI](https://github.com/fsinama/owl-bank-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/fsinama/owl-bank-sync/actions/workflows/ci.yml)

Pull booked bank operations from an open-banking aggregator and get them as signed integer cents with stable ids. One library, one command line, one small HTTP API that an n8n "HTTP Request" node can call. Node.js 22, no runtime dependency.

Extracted from Envidan, the n8n workflow of M-Serve that feeds MyPixelle. All test data is invented.

## Problem

Open-banking aggregators all say the same thing differently: Enable Banking signs its own RS256 tokens and gives unsigned amounts with a `CRDT`/`DBIT` flag, GoCardless wants a secret pair and gives signed strings, pagination and pending operations differ, and none of them gives an id that survives a re-read. Every automation ends up rewriting that glue, often with floats. owl-bank-sync does it once, behind one interface.

| | Enable Banking | GoCardless Bank Account Data |
|---|---|---|
| Status | default, free restricted mode for your own accounts | closed to new sign-ups since July 2025, kept for existing accounts |
| Auth | JWT RS256 signed with the application key | `secret_id` + `secret_key`, access token cached |
| Consent | `/auth` then `/sessions` with the returned code | agreement then requisition |
| Kept | `status = BOOK` only, every page | `booked` only |

Another aggregator is one class implementing `BankProvider` (`listInstitutions`, `startLink`, `completeLink`, `listOperations`).

## What you get

```json
{
  "id": "3f1c2a9e-7b4d-4e0a-9c11-5d2e8f0a6b73",
  "provider": "enable-banking",
  "accountId": "uid-from-the-aggregator",
  "bookingDate": "2026-12-10",
  "valueDate": "2026-12-10",
  "amount": -4520,
  "currency": "EUR",
  "label": "CB BOULANGERIE EXEMPLE",
  "reference": "REF-A",
  "accountName": "Bank",
  "target": null
}
```

- `amount` is in cents, negative for money out. Amounts are parsed as text; more than two decimals is an error, never a rounding.
- `id` is a UUID derived from aggregator, account and bank reference: reading the same operation twice gives the same id, so a destination can ignore what it already has. With `OWL_BANK_ID_NAMESPACE=envidan` the ids match the ones of the Envidan workflow.
- Pending operations are skipped: they can still change.

## Install

```bash
npm install -g github:fsinama/owl-bank-sync
```

## Configuration

Everything comes from environment variables; see `.env.example`. Secrets are never printed, logged or written to disk.

| Variable | Meaning |
|---|---|
| `OWL_BANK_PROVIDER` | `enable-banking` (default) or `gocardless` |
| `OWL_BANK_EB_APP_ID`, `OWL_BANK_EB_PRIVATE_KEY_FILE` (or `OWL_BANK_EB_PRIVATE_KEY` with `\n`) | Enable Banking application |
| `OWL_BANK_GC_SECRET_ID`, `OWL_BANK_GC_SECRET_KEY` | GoCardless secrets |
| `OWL_BANK_REDIRECT_URL` | return address declared for the bank consent |
| `OWL_BANK_ACCOUNTS` | JSON array: `[{"provider":"enable-banking","accountId":"…","name":"Bank","target":"…"}]` |
| `OWL_BANK_DAYS` | days read back on each run (7) |
| `OWL_BANK_API_TOKEN` | bearer token of the HTTP API, 24 characters at least |
| `OWL_BANK_MYPIXELLE_URL`, `_TOKEN`, `_HOUSEHOLD` | MyPixelle destination (optional) |
| `OWL_BANK_OPENROUTER_KEY`, `OWL_BANK_OPENROUTER_MODEL` | optional categorisation, `:free` model with zero retention |

## Command line

```bash
owl-bank-sync institutions --country FR
owl-bank-sync link "Exact bank name" --country FR      # prints a consent URL, then asks for the return page
owl-bank-sync operations --days 30 --format ndjson
owl-bank-sync operations --provider gocardless --account <id> --from 2026-11-01 --format csv
owl-bank-sync sync-mypixelle --days 7                  # dry run; add --apply to write
owl-bank-sync serve --port 8787
```

Exit codes: 0 ok, 1 usage or configuration, 2 aggregator error. CSV output neutralises spreadsheet formulas.

## HTTP API

`owl-bank-sync serve` listens on `127.0.0.1:8787` by default. Every route but `/health` needs `Authorization: Bearer $OWL_BANK_API_TOKEN`. Bodies are JSON, 64 KB at most.

| Route | Body or query | Answer |
|---|---|---|
| `GET /health` | | `{"status":"ok"}` |
| `GET /v1/providers` | | supported and default aggregators |
| `GET /v1/institutions` | `?provider=&country=FR` | banks of a country |
| `POST /v1/links` | `{provider?, institutionId, country?, redirectUrl?, validDays?}` | `{url, linkId}` |
| `POST /v1/links/complete` | `{provider?, linkId, callbackUrl?}` | linked accounts, IBAN masked |
| `POST /v1/operations` | `{provider?, accounts?, days?, dateFrom?, dateTo?}` | `{count, operations}` |
| `POST /v1/sync/mypixelle` | `{days?, apply?, categorize?}` | counts only, no label or amount |

Errors: 400 bad input or configuration, 401 token, 404, 413 body too large, 502 aggregator error (with its status), 500 without detail.

## n8n

`n8n/owl-bank-sync.workflow.json` is a two-node workflow, imported inactive: a schedule every 6 hours and an HTTP Request to `POST /v1/sync/mypixelle` as a dry run. Set `OWL_BANK_SYNC_URL` in the n8n container, create a "Header Auth" credential (`Authorization` / `Bearer …`) and select it on the HTTP node. To route the operations elsewhere, call `POST /v1/operations` instead and split the `operations` array.

## Library

```ts
import { EnableBankingProvider, collectOperations } from "owl-bank-sync";

const provider = new EnableBankingProvider({ applicationId, privateKeyPem });
const operations = await collectOperations({
  accounts: [{ accountId: "uid-from-the-aggregator", name: "Bank" }],
  defaultProvider: "enable-banking",
  providerFor: () => provider,
  days: 7,
});
```

## MyPixelle destination

`sync-mypixelle` (and the matching route) sends the operations to the MyPixelle MCP server: `match-statement-rows` by batches of 100, then `add-lines` for the operations MyPixelle does not know, ticked, by batches of 50. It is a dry run unless `apply` is set. With an OpenRouter key, the missing operations are categorised first: only the masked label (IBANs and digit runs replaced) and the direction leave, never the amount, date, bank or account; `zdr` and `data_collection: deny` are required; a slug outside the household list is ignored and an outage leaves the line uncategorised.

## Develop

```bash
npm ci
npm run lint
npm test
npm run build
```

## License

MIT
