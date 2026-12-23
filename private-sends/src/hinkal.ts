/**
 * Hinkal private sends: this wallet pays Hinkal's shielded pool on BNB Chain, and Hinkal pays the recipient's normal
 * 0x address from the pool. The deposit names no recipient; the payout names no sender.
 *
 * Trust: Hinkal's server runs in a hardware enclave and learns both sides in order to pay out. It never gets a key
 * that can move this wallet's money: the wallet signs one deposit, whose contract, token, amount and layout are
 * checked here first. Two kinds of session keep it that way:
 *   read    quotes the fee and follows an order; its message gives no consent to transactions
 *   order   made only after the user confirms, lives 15 minutes, its key stays in memory for that one order
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1";
import { decodeAbiParameters, encodeAbiParameters, getAddress, type Hex } from "viem";
import { pjson } from "./net";

const API = "https://api.hinkal.io";
export const HINKAL_BNB = "0x7cb60446d7635C68EDf1c568cac74A1f98c1Cfa4";
export const DEPOSIT_SELECTOR = "0xbb3b5d78";
export const NATIVE = "0x0000000000000000000000000000000000000000";
const CHAIN_ID = 56;

/** Signs an EIP-191 text message with the user's EVM key, through the signer. */
export type SignText = (message: string) => Promise<Hex>;
export type HinkalSession = { id: string; key: Uint8Array };

const sigOf = (key: Uint8Array, payload: string) =>
  Buffer.from(secp256k1.sign(createHash("sha256").update(payload).digest(), key).toCompactRawBytes()).toString("hex");

export function sessionMessage(sessionId: string, publicKey: string, order: boolean) {
  return ["Authorize Hinkal session", `Session ID: ${sessionId}`, `Public Key: ${publicKey}`, ...(order ? ["This signature can also be used to submit transactions."] : [])].join("\n");
}

export async function openSession(address: string, sign: SignText, kind: "read" | "order"): Promise<HinkalSession> {
  const key = randomBytes(32), id = randomUUID();
  const pub = Buffer.from(secp256k1.getPublicKey(key, true)).toString("hex");
  const body = JSON.stringify({
    signature: await sign(sessionMessage(id, pub, kind === "order")), address, sessionId: id, clientPublicKey: pub, nonce: randomUUID(),
    useEIP712: kind === "read", expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  });
  await pjson("Hinkal", `${API}/create-session`, { method: "POST", headers: { "content-type": "application/json", "x-hinkal-request-signature": sigOf(key, body) }, body });
  return { id, key };
}

async function get<T>(s: HinkalSession, route: string, path: string, params: Record<string, string>): Promise<T> {
  const q = new URLSearchParams({ sessionId: s.id, nonce: randomUUID(), ...params }).toString();
  return pjson<T>("Hinkal", `${API}${path}?${q}`, { headers: { "x-hinkal-request-signature": sigOf(s.key, `GET ${route}\n${q}`) } });
}

/** Hinkal's fee for one payout: a flat part that covers the payout's gas, and a share of the amount. */
export async function sendFee(s: HinkalSession, token: string, units: bigint): Promise<bigint> {
  const f = await get<{ feeAmount: string; hinkalVariableRateBps: number; partnerFeeBps?: number }>(s, "/get-fee", "/get-fee", { chainId: String(CHAIN_ID), feeToken: token, tokenAddresses: token, externalActionId: "Transact" });
  const bps = BigInt(Math.ceil(Number(f.hinkalVariableRateBps ?? 0) + Number(f.partnerFeeBps ?? 0)));
  return BigInt(f.feeAmount) + (units * bps) / 10_000n;
}

export type HinkalOrder = { orderId: string; amountIn: bigint; fee: bigint; data: Hex; value: bigint };

/** Asks for the deposit that pays `to` exactly `units`. Hinkal learns the recipient here, so only call it after Confirm. */
export async function createOrder(s: HinkalSession, p: { token: string; to: string; units: bigint; payBy?: number }): Promise<HinkalOrder> {
  const body = JSON.stringify({
    sessionId: s.id, nonce: randomUUID(), chainId: CHAIN_ID, tokenAddress: p.token, recipients: [{ address: p.to, amount: p.units.toString() }],
    timestamp: Date.now(), ...(p.payBy ? { txCompletionTime: p.payBy } : {}),
  });
  const o = await pjson<any>("Hinkal", `${API}/private-send`, { method: "POST", headers: { "content-type": "application/json", "x-hinkal-request-signature": sigOf(s.key, `POST /private-send\n${body}`) }, body });
  const amountIn = BigInt(o.amountIn), data = String(o.txData?.data) as Hex, value = BigInt(o.txData?.value ?? 0);
  if (BigInt(o.amountOut) !== p.units) throw new Error("Hinkal's order pays a different amount than the card. Nothing was sent.");
  checkDeposit({ to: o.txData?.to, data, value }, { token: p.token, amountIn, orderId: o.orderId, recipient: p.to });
  return { orderId: o.orderId, amountIn, fee: BigInt(o.fee), data, value };
}

const DEPOSIT = [
  { type: "address[]" }, { type: "uint256[]" },
  { type: "tuple[]", components: [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }] },
  { type: "bytes[]" }, { type: "uint256" }, { type: "string" },
] as const;

/** Refuses any deposit that isn't exactly: this pool, this one token, this amount, this order, and no recipient in sight. */
export function checkDeposit(tx: { to: unknown; data: Hex; value: bigint }, want: { token: string; amountIn: bigint; orderId: string; recipient: string }) {
  const no = (why: string) => new Error(`Hinkal's deposit doesn't match the card (${why}). Nothing was sent.`);
  if (String(tx.to).toLowerCase() !== HINKAL_BNB.toLowerCase()) throw no("another contract");
  if (tx.data.slice(0, 10).toLowerCase() !== DEPOSIT_SELECTOR) throw no("another action");
  const args = `0x${tx.data.slice(10)}` as Hex;
  let d: readonly [readonly string[], readonly bigint[], readonly unknown[], readonly string[], bigint, string];
  try { d = decodeAbiParameters(DEPOSIT, args) as typeof d; } catch { throw no("unknown layout"); }
  if (encodeAbiParameters(DEPOSIT, d as never).toLowerCase() !== args.toLowerCase()) throw no("extra data");
  if (d[0].length !== 1 || getAddress(d[0][0]) !== getAddress(want.token)) throw no("another token");
  if (d[1].length !== 1 || d[1][0] !== want.amountIn) throw no("another amount");
  if (d[5] !== want.orderId) throw no("another order");
  const native = want.token.toLowerCase() === NATIVE;
  if (tx.value !== (native ? want.amountIn : 0n)) throw no("another BNB amount");
  if (args.toLowerCase().includes(want.recipient.slice(2).toLowerCase())) throw no("it would show the recipient");
}

export type HinkalStatus = { status: "processing" | "scheduled" | "failed"; scheduledTransactions?: { status: string; txHash?: string; scheduledTime?: string }[] };
export const orderStatus = (s: HinkalSession, orderId: string) => {
  if (!/^[0-9a-f-]{36}$/i.test(orderId)) throw new Error("Unknown Hinkal order");
  return get<HinkalStatus>(s, "/private-send/:orderId", `/private-send/${orderId}`, {});
};
