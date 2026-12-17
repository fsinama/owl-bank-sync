// Signature d'un jeton JWT RS256, sans dépendance : seul node:crypto est utilisé.
import { createSign } from "node:crypto";

function base64Url(content: string | Buffer): string {
  return Buffer.from(content).toString("base64url");
}

/** Signe un JWT RS256 avec la clé privée PEM donnée. */
export function signRs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  privateKeyPem: string,
): string {
  const signedPart = `${base64Url(JSON.stringify({ typ: "JWT", alg: "RS256", ...header }))}.${base64Url(JSON.stringify(payload))}`;
  const signature = createSign("RSA-SHA256").update(signedPart).sign(privateKeyPem);
  return `${signedPart}.${base64Url(signature)}`;
}
