// Identifiants stables : la même opération bancaire donne toujours le même UUID.
import { createHash } from "node:crypto";

/**
 * UUID de forme v4 tiré d'une empreinte SHA-256 du texte source.
 * Même calcul que le workflow n8n Envidan : avec l'espace de noms « envidan », les ids sont identiques.
 */
export function stableUuid(sourceText: string): string {
  const digits = createHash("sha256").update(sourceText).digest("hex").slice(0, 32).split("");
  digits[12] = "4";
  digits[16] = ["8", "9", "a", "b"][Number.parseInt(digits[16] ?? "0", 16) % 4] ?? "8";
  const joined = digits.join("");
  return `${joined.slice(0, 8)}-${joined.slice(8, 12)}-${joined.slice(12, 16)}-${joined.slice(16, 20)}-${joined.slice(20)}`;
}

/** Identifiant d'une opération : espace de noms, compte, puis référence bancaire. */
export function operationId(namespace: string, accountId: string, reference: string): string {
  return stableUuid(`${namespace}|${accountId}|${reference}`);
}
