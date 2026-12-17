// Faux fetch pour les tests : chaque appel est noté, la réponse vient d'une fonction de routage.
import type { FetchLike } from "../src/types.ts";

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: unknown;
}

export type Route = (call: RecordedCall) => {
  status?: number;
  body: unknown;
  contentType?: string;
};

export function fakeFetch(route: Route): { fetchImpl: FetchLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const call: RecordedCall = {
      method: init?.method ?? "GET",
      url: new URL(input),
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const answer = route(call);
    const payload = typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body);
    return new Response(payload, {
      status: answer.status ?? 200,
      headers: { "Content-Type": answer.contentType ?? "application/json" },
    });
  };
  return { fetchImpl, calls };
}
