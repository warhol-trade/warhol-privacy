/** Requests to the private routes' services. With the mixnet on, they wait for the tunnel and never go around it. */
import { mixnetWanted, startMixnet } from "./mixnet";

async function pfetch(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  if (mixnetWanted()) await startMixnet();
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

export async function pjson<T>(name: string, url: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<T> {
  let r: Response;
  const go = () => pfetch(url, init, timeoutMs);
  // a read that got no answer is asked once more; anything that creates or sends something never is
  try { r = await ((init.method ?? "GET") === "GET" ? go().catch(go) : go()); } catch (e) { throw new Error(`${name} didn't answer (${(e as Error).message}). Try again in a moment.`); }
  const text = await r.text();
  let j: any;
  try { j = JSON.parse(text); } catch { throw new Error(`${name} answered with an error (${r.status}). Try again in a moment.`); }
  if (!r.ok) throw new Error(`${name}: ${String(j?.message ?? j?.error ?? r.status).slice(0, 200)}`);
  return j as T;
}
