// Conversion des montants texte des banques en centimes entiers, sans jamais passer par un flottant.

export class AmountError extends Error {
  override name = "AmountError";
}

/**
 * Convertit « 12.5 », « -1234.56 », « 0,99 » ou « +3 » en centimes signés.
 * Refuse plus de deux décimales et tout séparateur de milliers : mieux vaut une erreur qu'un montant faux.
 */
export function toCents(amountText: string | number): number {
  const cleaned = String(amountText).trim().replace(",", ".");
  const match = /^([+-]?)(\d+)(?:\.(\d{1,2}))?$/.exec(cleaned);
  if (match === null) {
    throw new AmountError(`Unreadable amount: ${String(amountText).slice(0, 40)}`);
  }
  const units = Number(match[2]);
  const cents = units * 100 + Number((match[3] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(cents)) {
    throw new AmountError("Amount out of range");
  }
  return match[1] === "-" ? -cents : cents;
}
