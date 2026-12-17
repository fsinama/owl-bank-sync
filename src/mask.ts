// Masquage des données sensibles avant tout affichage ou envoi à un service tiers.

/** Garde les quatre derniers caractères d'un IBAN, le reste devient des étoiles. */
export function maskIban(ibanText: string | null | undefined): string | null {
  if (!ibanText) {
    return null;
  }
  const compact = String(ibanText).replace(/\s+/g, "");
  return `**** ${compact.slice(-4)}`;
}

/** Remplace chaque IBAN et chaque suite d'au moins cinq chiffres (espaces compris) par « **** ». */
export function maskLabel(labelText: string): string {
  return labelText
    .replace(/\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, "****")
    .replace(/\d[\d ]{3,}\d/g, "****");
}
