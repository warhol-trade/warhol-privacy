// For reading: this is the part inside Warhol. It uses Warhol's wallet, cards and signer, which aren't in this repository.
/**
 * Private sends to a normal 0x address (Hinkal), a Zcash address (NEAR Intents) and an AnomaPay address. Same shape as every Warhol move:
 * prepare makes a card with checks, the user confirms, run re-checks everything and signs through the signer.
 * Railgun sends (0zk addresses) live in ../private-send.ts and share the same intent kind.
 */
import { privateSendSummary } from "../private-send";
import { formatUnits, getAddress, isAddress, parseUnits, encodeFunctionData, erc20Abi, type Hex } from "viem";
import { CHAINS } from "../chains/registry";
import { sql } from "../db";
import { estimateCost, evmAddressKind, evmBalanceRaw, evmClient, evmSend, feeFields, feeOf, transferCall, type EvmCall } from "../evm";
import { encodeTyped } from "../evm-sign";
import { ensureEvmGas, gasFromOf, planEvmGas } from "../evm-gas";
import { relayToken } from "../relay-swap";
import { prices, tokenPriceByContract } from "../coingecko";
import { backend, type SignScope } from "../signer";
import { ensureEvmAddress, getAccount } from "../users";
import { baseChecks, fmtUsd, getIntent, insertIntent, type Check, type IntentView } from "../intents";
import * as hinkal from "./hinkal";
import * as near from "./near-intents";
import * as anoma from "./anoma";
import { PERMIT2 } from "../chains/registry";
import { amountStandsOut, railFor, routeInfo, type Rail } from "./routes";
import { decodeZcash } from "./zcash";

export type PrivateSendParams = { asset: string; amount: number; to: string; spreadMinutes?: number };
export const MAX_SPREAD_MIN = 240;
const DEPOSIT_GAS = 1_200_000n, TRANSFER_GAS = 80_000n, APPROVE_GAS = 60_000n;
const fmtAmt = (n: number) => Number(n).toLocaleString("en-US", { maximumFractionDigits: 6 });
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-6)}`;

const signText = (userId: string, scope: SignScope): hinkal.SignText => async (m) => {
  const [sig] = await backend().signEvm({ userId }, scope, "evm_message", [new Uint8Array(Buffer.from(m, "utf8"))]);
  return `0x${Buffer.from(sig).toString("hex")}`;
};

/** PRIVATE_ROUTES: "all", or the user ids that may use the newer routes (Hinkal, Zcash) while they are tested. Empty = off. */
export function routeOpen(userId: string, setting = process.env.PRIVATE_ROUTES ?? ""): boolean {
  const v = setting.split(",").map((x) => x.trim()).filter(Boolean);
  return v.includes("all") || v.includes(userId);
}

/** PRIVATE_ROUTES_OFF: routes shut for everyone on this server, e.g. "anoma" where AnomaPay doesn't serve the server's region. */
export function routeOff(rail: Rail, setting = process.env.PRIVATE_ROUTES_OFF ?? ""): boolean {
  return setting.split(",").map((x) => x.trim()).includes(rail);
}
/** The routes this user can use right now, best known first. */
export const openRoutes = (userId: string): Rail[] => (routeOpen(userId) ? (["hinkal", "anoma", "zcash", "railgun"] as const).filter((r) => !routeOff(r)) : ["railgun"]);

/** One entry for every private send: the address decides the route. */
export async function preparePrivate(userId: string, p: PrivateSendParams, agent: string | null) {
  const rail = railFor(p.to);
  if (!rail) throw new Error(`"${p.to.slice(0, 24)}" isn't an address a private send can pay. Use a 0x address on BNB Chain, a Railgun address (0zk1…), a Zcash address (u1…) or an AnomaPay address.`);
  if (rail === "railgun") return (await import("../private-send")).preparePrivateSend(userId, p, agent);

  if (!routeOpen(userId)) throw new Error("Private sends to 0x, Zcash and AnomaPay addresses are still being tested. Railgun addresses (0zk1…) work now.");
  if (routeOff(rail)) throw new Error(`${routeInfo(rail, false).name} isn't available through Warhol right now. Nothing was sent.`);
  const acct = (await getAccount(userId))!;
  const from = await ensureEvmAddress(userId, acct.evmAddress);
  if (!from) throw new Error("Your EVM address is being set up. Try again in a moment.");
  const c = CHAINS.bnb;
  const native = p.asset.trim().toUpperCase() === "BNB";
  const t = native ? { address: null, symbol: "BNB", decimals: 18, logo: "/tokens/bnb.png", verified: true } : await relayToken("bnb", p.asset);
  if (!t || (!native && !t.address)) throw new Error(`Couldn't find ${p.asset} on BNB Chain.`);
  if (!t.verified) throw new Error(`${t.symbol} is not on Relay's verified list, so it can't be sent privately here.`);
  const token = native ? null : getAddress(t.address!);
  const units = parseUnits(p.amount.toFixed(Math.min(t.decimals, 18)), t.decimals);
  if (units <= 0n) throw new Error("The amount is too small.");
  const amount = Number(formatUnits(units, t.decimals));
  const [haveRaw, price] = await Promise.all([evmBalanceRaw("bnb", from, token), usdPrice(t.symbol, token)]);
  const r = rail === "hinkal"
    ? await hinkalPart(userId, from, p, token, units, t.decimals, t.symbol, amount)
    : rail === "anoma" ? await anomaPart(from, p, token, units, t.symbol, amount)
    : await zcashPart(from, p, token, units, t.symbol);
  const pay = BigInt(r.payUnits), payAmount = Number(formatUnits(pay, t.decimals));
  const usd = price != null ? payAmount * price : 0;

  const checks: Check[] = await baseChecks(acct, usd);
  checks.splice(1, 0, r.recipient);
  checks.push({ name: "Balance", ok: haveRaw >= pay, detail: `${fmtAmt(Number(formatUnits(haveRaw, t.decimals)))} ${t.symbol} on ${c.name}${haveRaw >= pay ? "" : `; this needs ${fmtAmt(payAmount)}`}` });
  if (price == null) checks.push({ name: "Price", ok: false, detail: `No price for ${t.symbol} right now, so it can't be checked against your limits` });
  const plan = await planEvmGas(userId, "bnb", from, r.gas * feeOf(await feeFields("bnb")), native ? pay : 0n);
  checks.push({ name: "Fees", ok: plan.ok, detail: plan.ok ? `${plan.detail}. ${r.feeText}` : plan.detail });
  checks.push(...r.notes);

  const quote = {
    chain: "bnb", chainId: c.chainId, chainName: c.name, chainLogo: c.logo, rail, venue: routeInfo(rail).name, route: routeInfo(rail, near.confidentialOn()), label: "Private send",
    asset: t.symbol, token, native, decimals: t.decimals, icon: t.logo, amount, usd, from, units: units.toString(), payUnits: pay.toString(), payAmount,
    to: { id: null, saved: false, private: true, address: r.to, label: short(r.to) }, ...r.quote,
    gas: plan.ok ? (plan.mode === "tank" ? { by: "warhol", usd: plan.usd, topUpWei: plan.topUpWei.toString() } : { by: "you" }) : null, gasFrom: gasFromOf(plan),
    asOf: new Date().toISOString(),
  };
  return insertIntent(acct, "private_send", { asset: token ?? "BNB", amount, to: r.to, chain: "bnb", ...(p.spreadMinutes ? { spreadMinutes: p.spreadMinutes } : {}) }, quote, usd, checks, agent);
}

type Part = { to: string; payUnits: bigint; gas: bigint; recipient: Check; notes: Check[]; feeText: string; quote: Record<string, unknown> };

async function hinkalPart(userId: string, from: string, p: PrivateSendParams, token: string | null, units: bigint, decimals: number, symbol: string, amount: number): Promise<Part> {
  if (!isAddress(p.to.trim(), { strict: false })) throw new Error("That isn't a valid 0x address.");
  const raw = p.to.trim(), to = getAddress(raw);
  // a mixed-case address carries a checksum: when it fails, a letter is wrong
  if (/[a-f]/.test(raw.slice(2)) && /[A-F]/.test(raw.slice(2)) && raw !== to) throw new Error("That address doesn't check out: a letter is wrong. Copy it again.");
  if (to === getAddress(from)) throw new Error("That is your own Warhol wallet. Paying yourself would tie the pool payout to this wallet.");
  if (BigInt(to) < 65_536n) throw new Error("That address belongs to the network, not a person.");
  const spread = Math.round(p.spreadMinutes ?? 0);
  if (spread < 0 || spread > MAX_SPREAD_MIN) throw new Error(`The payout can be spread over at most ${MAX_SPREAD_MIN} minutes.`);
  const kind = await evmAddressKind("bnb", to);
  // the read session can quote but not move anything, and Hinkal isn't told the recipient until the user confirms
  const s = await hinkal.openSession(from, signText(userId, { read: true }), "read");
  const fee = await hinkal.sendFee(s, token ?? hinkal.NATIVE, units);
  const max = units + (fee * 125n) / 100n; // the payout's gas share can move a little before Confirm
  const feeAmt = Number(formatUnits(fee, decimals));
  return {
    to, payUnits: max, gas: DEPOSIT_GAS + (token ? APPROVE_GAS : 0n),
    recipient: { name: "Recipient", ok: kind !== "token", detail: kind === "token" ? "That is a token's contract, not a person. Money sent there is lost" : `${kind === "contract" ? "A contract, not a plain wallet: make sure it can receive this. " : ""}Gets the money from Hinkal's pool. Check every character: a send can't be undone` },
    notes: [
      { name: "Who can tell", ok: true, detail: "Nobody can read the link on chain. Hinkal's enclave server knows both sides, because it makes the payout" },
      ...(amountStandsOut(amount) ? [{ name: "Amount", ok: true, detail: "An unusual amount is easier to match between deposit and payout. A round one blends in better" }] : []),
      ...(!spread ? [{ name: "Timing", ok: true, detail: "Pays out right away. Spreading it over an hour makes the two sides harder to match" }] : []),
    ],
    feeText: `Hinkal keeps about ${fmtAmt(feeAmt)} ${symbol}`,
    quote: { arrives: amount, arrivesSymbol: symbol, fee: feeAmt, spreadMinutes: spread, pool: hinkal.HINKAL_BNB },
  };
}

async function zcashPart(from: string, p: PrivateSendParams, token: string | null, units: bigint, symbol: string): Promise<Part> {
  const z = decodeZcash(p.to), conf = near.confidentialOn();
  const asset = await near.bnbAsset(token);
  if (!asset) throw new Error(`NEAR Intents doesn't take ${symbol} from BNB Chain. Use USDT, USDC or BNB.`);
  const q = await near.zecQuote({ asset: asset.assetId, units, to: z.address, refundTo: from, dry: true });
  const out = Number(q.amountOutFormatted), min = Number(formatUnits(BigInt(q.minAmountOut), 8));
  return {
    to: z.address, payUnits: units, gas: TRANSFER_GAS,
    recipient: { name: "Recipient", ok: true, detail: `${z.shielded ? "A shielded Zcash address: Zcash's ledger won't show who was paid" : "A public Zcash address: anyone can see what it receives. A u1… address hides it"}. Check every character: a send can't be undone` },
    notes: [
      { name: "Who can tell", ok: true, detail: conf ? "Runs as a Confidential Intent: the swap stays off NEAR's public ledger. The deposit from this wallet is public" : "NEAR's public ledger links this deposit to the Zcash address. Use a fresh address, and move the ZEC once inside Zcash to break the trail" },
      { name: "If it fails", ok: true, detail: `The ${symbol} comes back to this wallet` },
    ],
    feeText: `At least ${min} ZEC arrives, all fees included`,
    quote: { arrives: out, arrivesMin: min, minOut: q.minAmountOut, arrivesSymbol: "ZEC", arrivesUsd: Number(q.amountOutUsd), etaSec: q.timeEstimate, nearAsset: asset.assetId, shielded: z.shielded, confidential: conf },
  };
}

async function anomaPart(from: string, p: PrivateSendParams, token: string | null, units: bigint, symbol: string, amount: number): Promise<Part> {
  const a = anoma.decodeAnoma(p.to);
  if (!token) throw new Error("AnomaPay takes tokens, not BNB itself. Use USDT or USDC.");
  const cfg = await anoma.anomaConfig();
  if (!cfg.tokens.includes(token.toLowerCase())) throw new Error(`AnomaPay doesn't take ${symbol} on BNB Chain. Use USDT or USDC.`);
  await noAnomaFee(token, units, from, cfg.logic);
  return {
    to: a.address, payUnits: units, gas: APPROVE_GAS,
    recipient: { name: "Recipient", ok: true, detail: "A private AnomaPay address: the chain won't show who was paid. Check every character: a send can't be undone" },
    notes: [
      { name: "Who can tell", ok: true, detail: "Nobody can read the recipient on chain. AnomaPay's server knows both sides, because it makes the proof. It can't move the money" },
      ...(amountStandsOut(amount) ? [{ name: "Amount", ok: true, detail: "An unusual amount is easier to follow if the recipient later takes the same amount out. A round one blends in better" }] : []),
    ],
    feeText: "AnomaPay charges nothing and pays the network fee of the deposit",
    quote: { arrives: amount, arrivesSymbol: symbol, fee: 0 },
  };
}
async function noAnomaFee(token: string, units: bigint, from: string, logic: string) {
  // a fee would have to come out of the deposit, which this route doesn't build; it is 0 today
  if ((await anoma.depositFee(token, units, from, logic)) > 0n) throw new Error("AnomaPay has started charging a fee that Warhol doesn't handle yet. Nothing was sent.");
}

export async function runPrivate(userId: string, it: IntentView): Promise<{ hash: string }> {
  const q = it.quote as Record<string, any>, scope = { intentId: it.id };
  if (!q.rail || q.rail === "railgun") return (await import("../private-send")).runPrivateSend(userId, it);
  const from = (await getAccount(userId))!.evmAddress;
  if (!from || from !== q.from) throw new Error("Wallet changed since the card was made");
  const to = String(q.to?.address ?? "");
  if (!to || to !== (it.params as { to?: string }).to || railFor(to) !== q.rail) throw new Error("Recipient address is missing");
  const units = BigInt(q.units), token = q.token ? getAddress(q.token) : null;
  // kept on the intent before any money moves, so a payout can always be followed
  const track = (d: object) => sql()`update intents set quote = quote || ${JSON.stringify({ delivery: d })}::jsonb where id = ${it.id}`;

  const calls: EvmCall[] = [];
  let after: ((hash: string) => Promise<unknown>) | null = null;
  let finish: (() => Promise<string | null>) | null = null; // the last step when it isn't a transaction of this wallet
  let spend = units;
  if (q.rail === "hinkal") {
    const s = await hinkal.openSession(from, signText(userId, scope), "order");
    const o = await hinkal.createOrder(s, { token: token ?? hinkal.NATIVE, to, units, payBy: q.spreadMinutes ? Math.floor(Date.now() / 1000) + q.spreadMinutes * 60 : undefined });
    if (o.amountIn > BigInt(q.payUnits)) throw new Error("Hinkal's fee went up since the card was made. Ask again for a fresh one. Nothing was sent.");
    spend = o.amountIn;
    if (token) {
      const allowed = await evmClient("bnb").readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [from as Hex, hinkal.HINKAL_BNB] });
      if (allowed < o.amountIn) calls.push({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [hinkal.HINKAL_BNB, o.amountIn] }) });
    }
    calls.push({ to: hinkal.HINKAL_BNB, data: o.data, value: o.value });
    await track({ rail: "hinkal", orderId: o.orderId });
  } else if (q.rail === "anoma") {
    if (!token) throw new Error("AnomaPay takes tokens, not BNB itself.");
    const cfg = await anoma.anomaConfig();
    await noAnomaFee(token, units, from, cfg.logic);
    const allowed = await evmClient("bnb").readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [from as Hex, PERMIT2] });
    if (allowed < units) calls.push({ to: token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [PERMIT2, units] }) });
    finish = async () => {
      const dep = anoma.buildDeposit({ token, units, from, to: anoma.decodeAnoma(to), logic: cfg.logic }), permit = anoma.newPermit();
      const [signature] = await backend().signEvm({ userId }, scope, "evm_typed", [encodeTyped(anoma.permitTyped({ token, units, root: dep.root, ...permit }))]);
      const requestId = await anoma.submitDeposit(dep.body({ ...permit, signature })).catch((e) => {
        throw new Error(/didn't answer/.test((e as Error).message) ? "AnomaPay didn't answer, so the deposit may still go through in the next 15 minutes. Check your balance before trying again." : `${(e as Error).message} No money moved.`);
      });
      await track({ rail: "anoma", requestId });
      // the proof takes a while; after two minutes the send is left to finish on its own and private_routes follows it
      for (let i = 0; i < 60; i++) {
        const r = await anoma.depositResult(requestId).catch(() => null);
        if (r?.state === "failed") throw new Error(`AnomaPay couldn't make the deposit${r.error ? `: ${r.error}` : "."} No money moved.`);
        if (r?.state === "paid") return r.hash;
        await new Promise((ok) => setTimeout(ok, 2000));
      }
      return null;
    };
  } else {
    const conf = near.confidentialOn();
    if (conf !== Boolean(q.confidential)) throw new Error("The route's privacy mode changed since the card was made. Ask again. Nothing was sent.");
    const live = await near.zecQuote({ asset: q.nearAsset, units, to, refundTo: from, dry: false });
    if (BigInt(live.minAmountOut) * 1000n < BigInt(q.minOut) * 995n) throw new Error("The ZEC price moved since the card was made. Ask again for a fresh one. Nothing was sent.");
    if ((await evmAddressKind("bnb", live.depositAddress!)) === "token") throw new Error("NEAR Intents gave a bad deposit address. Nothing was sent.");
    calls.push(transferCall({ address: token, decimals: q.decimals }, live.depositAddress!, "raw", units));
    await track({ rail: "zcash", depositAddress: live.depositAddress });
    after = (hash) => near.submitDeposit(hash, live.depositAddress!).catch(() => null); // only speeds it up; NEAR also watches the address
  }

  const gas = q.rail === "hinkal" ? DEPOSIT_GAS + BigInt(calls.length - 1) * APPROVE_GAS : q.rail === "anoma" ? BigInt(calls.length) * APPROVE_GAS : TRANSFER_GAS;
  if (calls.length) {
    const plan = await planEvmGas(userId, "bnb", from, gas * feeOf(await feeFields("bnb")) * 13n / 10n, token ? 0n : spend);
    if (!plan.ok) throw new Error(plan.detail);
    await ensureEvmGas(userId, "bnb", from, plan, scope);
  }
  let last = "";
  for (const [i, call] of calls.entries()) {
    const est = await estimateCost("bnb", from, call).catch((e) => { throw new Error(`${i === calls.length - 1 ? `${q.venue} refused the deposit` : "Step refused"}: ${(e as Error).message.split("\n")[0]}. ${i ? "Only the approval went through; no money moved." : "Nothing was sent."}`); });
    last = (await evmSend("bnb", { userId }, from, scope, call, est)).hash;
  }
  if (finish) last = (await finish()) ?? last;
  if (after) await after(last);
  return { hash: last };
}

export type Delivery = { state: "waiting" | "paid" | "returned" | "failed" | "unknown"; text: string; txs: { hash: string; url: string }[] };

/** Where the money of a finished private send is now, asked live from the route. */
export async function privateDelivery(userId: string, intentId: string): Promise<Delivery> {
  const it = await getIntent(userId, intentId);
  if (!it || it.kind !== "private_send") throw new Error("That isn't one of your private sends.");
  const q = it.quote as Record<string, any>, d = q?.delivery;
  if (it.status !== "done") return { state: "unknown", text: `The send itself is ${it.status.replace("_", " ")}, so there is nothing to follow yet.`, txs: [] };
  if (!d) return { state: "paid", text: "Railgun credited the private address in the same transaction. Its owner can move it after about an hour.", txs: [] };
  if (d.rail === "hinkal") {
    const s = await hinkal.openSession(q.from, signText(userId, { read: true }), "read");
    const r = await hinkal.orderStatus(s, d.orderId), xs = r.scheduledTransactions ?? [];
    const txs = xs.filter((x) => x.txHash).map((x) => ({ hash: x.txHash!, url: `https://bscscan.com/tx/${x.txHash}` }));
    if (r.status === "failed" || xs.some((x) => x.status === "failed")) return { state: "failed", text: `Hinkal couldn't make the payout. The money is in Hinkal's pool; its support can trace order ${d.orderId}.`, txs };
    if (xs.length && xs.every((x) => x.status === "completed")) return { state: "paid", text: `${fmtAmt(q.arrives)} ${q.asset} paid from Hinkal's pool.`, txs };
    return { state: "waiting", text: xs.length ? "Hinkal has the money and the payout is queued." : "Hinkal is picking up the deposit.", txs };
  }
  if (d.rail === "anoma") {
    const r = await anoma.depositResult(d.requestId), txs = r.hash ? [{ hash: r.hash, url: `https://bscscan.com/tx/${r.hash}` }] : [];
    if (r.state === "paid") return { state: "paid", text: `${fmtAmt(q.arrives)} ${q.asset} is in the recipient's AnomaPay account.`, txs };
    if (r.state === "failed") return { state: "failed", text: `AnomaPay couldn't make the deposit, so the ${q.asset} is still in your wallet.${r.error ? ` It said: ${r.error}` : ""}`, txs };
    return { state: "waiting", text: "AnomaPay is making the proof and sending the deposit.", txs };
  }
  const r = await near.swapStatus(d.depositAddress);
  const txs = (r.swapDetails?.destinationChainTxHashes ?? []).map((x) => ({ hash: x.hash, url: `https://mainnet.zcashexplorer.app/transactions/${x.hash}` }));
  if (r.status === "SUCCESS") return { state: "paid", text: `${r.swapDetails?.amountOutFormatted ?? fmtAmt(q.arrives)} ZEC paid on Zcash.`, txs };
  if (r.status === "REFUNDED") return { state: "returned", text: `The swap didn't go through, so the ${q.asset} went back to your wallet.`, txs };
  if (r.status === "FAILED") return { state: "failed", text: "NEAR Intents couldn't finish the swap. Its support can trace the deposit address on the card.", txs };
  return { state: "waiting", text: r.status === "PENDING_DEPOSIT" ? "NEAR Intents is picking up the deposit." : "The swap is running; ZEC usually lands within 5 minutes.", txs };
}

export function privateSummary(q: Record<string, any>): string {
  if (!q.rail || q.rail === "railgun") return privateSendSummary(q);
  const head = `Private send of ${fmtAmt(q.amount)} ${q.asset} on BNB Chain${q.usd ? ` (about ${fmtUsd(Number(q.usd))})` : ""} through ${q.venue} to ${q.to?.address}`;
  const r = q.route ?? {};
  const tail = `Sender: ${r.sender}. Recipient: ${r.recipient}. Trust: ${r.trust}. The card shows the full address; ask the user to check it before holding Confirm`;
  if (q.rail === "anoma") return `${head}. The recipient gets ${fmtAmt(q.arrives)} ${q.asset} in their AnomaPay account; no fee. ${tail}`;
  return q.rail === "hinkal"
    ? `${head}. The recipient gets exactly ${fmtAmt(q.arrives)} ${q.asset}${q.spreadMinutes ? ` within ${q.spreadMinutes} minutes` : ""}; Hinkal's fee is about ${fmtAmt(q.fee)} ${q.asset} on top. ${tail}`
    : `${head}. About ${q.arrives} ZEC arrives (at least ${q.arrivesMin})${q.confidential ? ", as a Confidential Intent" : ""}. ${tail}`;
}

async function usdPrice(symbol: string, token: string | null): Promise<number | null> {
  if (!token) return prices([CHAINS.bnb.gas.cgId]).then((p) => p.prices[CHAINS.bnb.gas.cgId]?.usd ?? null).catch(() => null);
  if (["USDT", "USDC", "USD1", "FDUSD"].includes(symbol.toUpperCase())) return 1;
  return tokenPriceByContract(token, CHAINS.bnb.cgPlatform).catch(() => null);
}
export type { Rail };
