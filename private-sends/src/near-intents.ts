/**
 * NEAR Intents through its 1Click API: pay from a BNB Chain token and have native ZEC arrive at a Zcash address.
 *
 * Two modes. With a partner key (NEAR_INTENTS_KEY) swaps run as Confidential Intents: amounts and parties stay off the
 * public intents ledger. Without one they run in public mode, where that ledger shows the Zcash address paid. The mode
 * is always named on the card. In both, the BNB Chain deposit is public.
 */
import { pjson } from "./net";

const API = "https://1click.chaindefuser.com/v0";
export const ZEC = "nep141:zec.omft.near";
const key = () => (process.env.NEAR_INTENTS_KEY ?? "").trim();
export const confidentialOn = () => key().length > 0;
const headers = () => ({ "content-type": "application/json", ...(key() ? { "x-api-key": key() } : {}) });

type Tok = { assetId: string; decimals: number; blockchain: string; symbol: string; contractAddress?: string };
let toks: { at: number; list: Tok[] } | null = null;
/** The 1Click asset for a BNB Chain token (null address = BNB), or null when it can't be paid with. */
export async function bnbAsset(address: string | null): Promise<Tok | null> {
  if (!toks || Date.now() - toks.at > 10 * 60_000) toks = { at: Date.now(), list: await pjson<Tok[]>("NEAR Intents", `${API}/tokens`) };
  return toks.list.find((t) => t.blockchain === "bsc" && (address ? t.contractAddress?.toLowerCase() === address.toLowerCase() : !t.contractAddress && t.symbol === "BNB")) ?? null;
}

export type Quote = { depositAddress?: string; depositMemo?: string; amountIn: string; amountOut: string; amountOutFormatted: string; amountOutUsd: string; minAmountOut: string; timeEstimate: number; deadline?: string };
type QuoteReply = { quote: Quote; quoteRequest?: Record<string, unknown> };

export async function zecQuote(p: { asset: string; units: bigint; to: string; refundTo: string; dry: boolean }): Promise<Quote> {
  const req = {
    dry: p.dry, swapType: "EXACT_INPUT", slippageTolerance: 100, originAsset: p.asset, depositType: "ORIGIN_CHAIN", destinationAsset: ZEC, amount: p.units.toString(),
    recipient: p.to, recipientType: "DESTINATION_CHAIN", refundTo: p.refundTo, refundType: "ORIGIN_CHAIN", deadline: new Date(Date.now() + 30 * 60_000).toISOString(),
    ...(confidentialOn() ? { confidentiality: "basic" } : {}),
  };
  const r = await pjson<QuoteReply>("NEAR Intents", `${API}/quote`, { method: "POST", headers: headers(), body: JSON.stringify(req) }, 25_000);
  checkQuote(r, req);
  return r.quote;
}

/** The reply must be for the request that was made: same money in, same person paid, same refund address, same mode. */
export function checkQuote(r: QuoteReply, req: Record<string, unknown>) {
  const no = (why: string) => new Error(`NEAR Intents' quote doesn't match the card (${why}). Nothing was sent.`);
  const echo = r.quoteRequest ?? {};
  for (const k of ["originAsset", "destinationAsset", "amount", "recipient", "refundTo", "refundType", "recipientType", "swapType"]) if (String(echo[k]) !== String(req[k])) throw no(k);
  if (req.confidentiality && echo.confidentiality !== req.confidentiality) throw no("not confidential");
  if (BigInt(r.quote.amountIn) !== BigInt(String(req.amount))) throw no("amount");
  if (!req.dry) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(r.quote.depositAddress ?? "")) throw no("deposit address");
    if (r.quote.depositMemo) throw no("needs a memo");
  }
}

export const submitDeposit = (txHash: string, depositAddress: string) =>
  pjson("NEAR Intents", `${API}/deposit/submit`, { method: "POST", headers: headers(), body: JSON.stringify({ txHash, depositAddress }) });

export type SwapStatus = { status: "KNOWN_DEPOSIT_TX" | "PENDING_DEPOSIT" | "INCOMPLETE_DEPOSIT" | "PROCESSING" | "SUCCESS" | "REFUNDED" | "FAILED"; swapDetails?: { amountOutFormatted?: string; destinationChainTxHashes?: { hash: string }[]; refundedAmountFormatted?: string } };
export const swapStatus = (depositAddress: string) => pjson<SwapStatus>("NEAR Intents", `${API}/status?depositAddress=${encodeURIComponent(depositAddress)}`, { headers: headers() });
