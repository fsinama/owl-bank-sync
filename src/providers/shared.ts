// Outils communs aux adaptateurs d'agrégateurs.

/** Garde un libellé lisible : espaces repliés, 200 caractères au plus. */
export function cleanLabel(rawLabel: string | null | undefined, fallback: string): string {
  const folded = (rawLabel ?? "").replace(/\s+/g, " ").trim();
  return (folded === "" ? fallback : folded).slice(0, 200);
}

/** Date du jour au format AAAA-MM-JJ, en temps universel. */
export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** Vérifie une date AAAA-MM-JJ avant de l'envoyer à une banque. */
export function assertIsoDate(dateText: string, fieldName: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateText) || Number.isNaN(Date.parse(dateText))) {
    throw new Error(`${fieldName} must be a YYYY-MM-DD date`);
  }
  return dateText;
}
