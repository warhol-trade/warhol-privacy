/**
 * Warhol over the Nym mixnet. With WARHOL_MIXNET=1 every fetch this process makes (BNB Chain RPC, prices, routes,
 * Hinkal, NEAR Intents) travels through Nym, so an RPC node or a partner API sees a Nym exit, not Warhol's server, and
 * can't use the connection to tie wallets together.
 *
 * It fails closed: if the tunnel is down or a request fails inside it, the request fails. Only the hosts in clearnet()
 * go direct, each with its reason. This hides the network address, not anything written on the chain.
 *
 * Needs Node 22+ and a long-lived process (the tunnel takes about 10 s to come up), so not a serverless function.
 */
type Fetch = typeof globalThis.fetch;
export type Flow = { host: string; route: "mixnet" | "clearnet"; reason: string | null; ms: number; ok: boolean };

const direct: Fetch = globalThis.fetch.bind(globalThis);
const MAX_AT_ONCE = 6; // the tunnel is one connection: a burst of reads queues here instead of timing out inside it
const TIMEOUT_MS = 45_000;
let ready: Promise<void> | null = null, up = false, busy = 0;
const queue: (() => void)[] = [], seen: Flow[] = [];

export const mixnetWanted = () => process.env.WARHOL_MIXNET === "1";
export const mixnetUp = () => up;
export const directFetch: Fetch = direct;
/** What this process sent and how, newest last (hosts only, never paths or bodies). */
export const flows = (): readonly Flow[] => seen;

/** Why a host goes direct, or null when it must use the mixnet. */
export function clearnet(host: string): string | null {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "validator.nymtech.net") return "Nym's own directory: the tunnel needs it to exist";
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return "this machine";
  const signer = process.env.SIGNER_URL ? new URL(process.env.SIGNER_URL).hostname : null;
  if (signer && h === signer) return "Warhol's own signer";
  return null;
}

async function slot<T>(f: () => Promise<T>): Promise<T> {
  if (busy >= MAX_AT_ONCE) await new Promise<void>((go) => queue.push(go)); else busy++;
  try { return await f(); } finally { const next = queue.shift(); if (next) next(); else busy--; }
}

/** Brings the tunnel up once and puts every later fetch in this process on it. */
export function startMixnet(): Promise<void> {
  return (ready ??= (async () => {
    const name = "@nymproject/mix-fetch"; // loaded only in this mode: it is 28 MB
    const nym = (await import(name)) as { setupMixTunnel: () => Promise<unknown>; mixFetch: Fetch };
    globalThis.fetch = (async (input: Parameters<Fetch>[0], init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (/^(data|blob|file):$/.test(url.protocol)) return direct(input, init); // bytes already on this machine: nothing goes out
      const t = performance.now(), reason = clearnet(url.hostname);
      const log = (ok: boolean) => { seen.push({ host: url.hostname, route: reason ? "clearnet" : "mixnet", reason, ms: Math.round(performance.now() - t), ok }); if (seen.length > 2000) seen.shift(); };
      try {
        if (!reason && !up) throw new Error("The private network isn't connected, so nothing was sent");
        // callers' own short timeouts are for the open internet: a mixnet round trip gets its own
        const r = reason ? await direct(input, init) : await slot(() => nym.mixFetch(input as string, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) }));
        log(true);
        return r;
      } catch (e) { log(false); throw e; }
    }) as Fetch;
    try { await nym.setupMixTunnel(); up = true; } catch (e) { ready = null; throw new Error(`The private network didn't connect: ${(e as Error).message}`); }
  })());
}
