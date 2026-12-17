// Types publics du paquet : une opération bancaire normalisée et le contrat d'un agrégateur.

/** Nom d'un agrégateur pris en charge. */
export type ProviderName = "enable-banking" | "gocardless";

/** Banque proposée par un agrégateur. `id` est la valeur à passer à `startLink`. */
export interface Institution {
  id: string;
  name: string;
  country: string;
}

/** Début d'un accord bancaire : l'adresse à ouvrir et l'identifiant à garder pour la suite. */
export interface LinkStart {
  url: string;
  linkId: string;
}

/** Compte obtenu après l'accord. L'IBAN n'est jamais rendu en clair. */
export interface LinkedAccount {
  accountId: string;
  name: string | null;
  ibanMasked: string | null;
  currency: string | null;
}

export interface LinkResult {
  accounts: LinkedAccount[];
  validUntil: string | null;
}

/** Opération comptabilisée, montant signé en centimes entiers (négatif = sortie). */
export interface BankOperation {
  /** UUID v4 stable tiré de la référence bancaire : relire la même opération donne le même id. */
  id: string;
  provider: ProviderName;
  accountId: string;
  bookingDate: string;
  valueDate: string | null;
  amount: number;
  currency: string;
  label: string;
  reference: string | null;
}

export interface DateRange {
  /** Premier jour lu, AAAA-MM-JJ. */
  dateFrom: string;
  /** Dernier jour lu, AAAA-MM-JJ ; aujourd'hui si absent. */
  dateTo?: string;
}

export interface StartLinkRequest {
  institutionId: string;
  country: string;
  redirectUrl: string;
  /** Durée de l'accord demandée, en jours (90 au plus chez la plupart des banques). */
  validDays?: number;
}

export interface CompleteLinkRequest {
  linkId: string;
  /** Adresse complète de la page de retour, avec ses paramètres. */
  callbackUrl?: string;
}

/** Contrat commun à tous les agrégateurs : en ajouter un revient à écrire cette interface. */
export interface BankProvider {
  readonly name: ProviderName;
  listInstitutions(country: string): Promise<Institution[]>;
  startLink(request: StartLinkRequest): Promise<LinkStart>;
  completeLink(request: CompleteLinkRequest): Promise<LinkResult>;
  listOperations(accountId: string, range: DateRange): Promise<BankOperation[]>;
}

/** Compte suivi par une synchronisation, tel qu'écrit dans OWL_BANK_ACCOUNTS. */
export interface TrackedAccount {
  provider?: ProviderName;
  accountId: string;
  /** Nom libre affiché dans les résumés (« Boursorama »). */
  name?: string;
  /** Identifiant du compte côté destination (par exemple un compte MyPixelle). */
  target?: string;
}

/** Fonction fetch injectable, pour les tests et les environnements sans fetch global. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;
