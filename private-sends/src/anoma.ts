/**
 * AnomaPay on BNB Chain: a deposit straight into someone's private AnomaPay address. The wallet signs one Permit2
 * message bound to exactly this deposit; AnomaPay's service makes the zero-knowledge proof, sends the transaction and
 * pays its gas. On chain: who deposited and how much, never whose address was credited.
 *
 * The Anoma Resource Machine's hashes are plain SHA-256, so they are written out here instead of loading Anoma's
 * package (88 MB of phone libraries). scripts/privacy-test.ts holds vectors made with @anomaorg/arm-bindings 2.0.
 * Endpoints and formats: anomapay.app's own client and github.com/anoma/anoma-app-sdk, read 23 Dec 2026.
 */
import { createHash, ECDH, randomBytes } from "node:crypto";
import { crc32 } from "node:zlib";
import { base58 } from "@scure/base";
import type { TypedDataDefinition } from "viem";
import { ANOMA_FORWARDER, PERMIT2 } from "./constants";
import { pjson } from "./net";

const API = "https://pay.v2.prod.heliax.app";
const PERMIT_SECONDS = 15 * 60;

const sha = (...parts: Uint8Array[]) => { const h = createHash("sha256"); for (const p of parts) h.update(p); return new Uint8Array(h.digest()); };
const hex = (s: string) => new Uint8Array(Buffer.from(s.replace(/^0x/, ""), "hex"));
const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
/** A public key in its long form, which is how a note names its owner. Throws when it is not on the curve. */
const long = (k: Uint8Array) => new Uint8Array(ECDH.convertKey(k, "secp256k1", undefined, undefined, "uncompressed") as Buffer);
const ascii = (s: string) => new Uint8Array(Buffer.from(s, "ascii"));
const u32 = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return new Uint8Array(b); };
const u128 = (n: bigint) => hex(n.toString(16).padStart(32, "0"));

export type AnomaAddress = { address: string; authority: Uint8Array; discovery: Uint8Array; encryption: Uint8Array; nkCommitment: Uint8Array };

/** An AnomaPay address: three public keys, a commitment and a checksum, in base58. */
export function decodeAnoma(raw: string): AnomaAddress {
  const address = raw.trim(); let b: Uint8Array;
  try { b = base58.decode(address); } catch { throw new Error("That isn't an AnomaPay address."); }
  if (b.length !== 135) throw new Error("That isn't an AnomaPay address: it is too short or too long. Copy it again from AnomaPay.");
  if (crc32(b.subarray(0, 131)) !== Buffer.from(b.subarray(131)).readUInt32BE()) throw new Error("That AnomaPay address doesn't check out: a letter is wrong or missing. Copy it again.");
  const r = { address, authority: b.slice(0, 33), discovery: b.slice(33, 66), encryption: b.slice(66, 99), nkCommitment: b.slice(99, 131) };
  for (const k of [r.authority, r.discovery, r.encryption]) { try { if (k[0] !== 2 && k[0] !== 3) throw 0; long(k); } catch { throw new Error("That AnomaPay address doesn't check out. Copy it again."); } }
  return r;
}

// ---------- resources ----------

export type Res = { logic: Uint8Array; label: Uint8Array; quantity: bigint; value: Uint8Array; ephemeral: boolean; nonce: Uint8Array; nkc: Uint8Array; seed: Uint8Array };
const expand = (r: Res, n: number) => sha(ascii("RISC0_ExpandSeed"), Uint8Array.of(n), r.seed, r.nonce);
export const commitment = (r: Res) => sha(r.logic, r.label, u128(r.quantity), r.value, Uint8Array.of(r.ephemeral ? 1 : 0), r.nonce, r.nkc, expand(r, 1));
export const nullifier = (r: Res, nk: Uint8Array) => sha(nk, r.nonce, expand(r, 0), commitment(r));
const encode = (r: Res) => ({
  is_ephemeral: r.ephemeral, quantity: r.quantity.toString(), logic_ref: b64(r.logic), label_ref: b64(r.label), value_ref: b64(r.value),
  nonce: b64(r.nonce), rand_seed: b64(r.seed), nk_commitment: b64(r.nkc),
});
const key = (k: Uint8Array) => Buffer.from(JSON.stringify(Buffer.from(k).toString("hex").toUpperCase())).toString("base64");

export type Deposit = { token: string; units: bigint; from: string; to: AnomaAddress; logic: string; random?: (n: number) => Uint8Array };

/** The two halves of a deposit (public dollars in, a private note for the recipient out) and the root that ties them together. */
export function buildDeposit(d: Deposit) {
  const rnd = d.random ?? ((n: number) => new Uint8Array(randomBytes(n)));
  const nk = rnd(32), logic = hex(d.logic), label = sha(hex(ANOMA_FORWARDER), hex(d.token)), value = new Uint8Array(32);
  value.set(hex(d.from), 0);
  const paid: Res = { logic, label, quantity: d.units, value, ephemeral: true, nonce: rnd(32), nkc: sha(nk), seed: rnd(32) };
  const nf = nullifier(paid, nk);
  const note: Res = {
    logic, label, quantity: d.units, value: sha(long(d.to.authority), d.to.encryption), ephemeral: false,
    nonce: sha(ascii("ARM_NONCE_DERIVATION"), u32(0), sha(nf)), nkc: d.to.nkCommitment, seed: rnd(32),
  };
  const root = `0x${Buffer.from(sha(nf, commitment(note))).toString("hex")}` as `0x${string}`;
  const body = (permit: { nonce: Uint8Array; deadline: number; signature: Uint8Array }) => ({
    resources: [
      { consumed: { resource: encode(paid), nullifierKey: b64(nk), witnessData: { TokenTransferEphemeralWrap: {
        permit2Data: { nonce: b64(permit.nonce), deadline: permit.deadline, signature: b64(permit.signature) }, senderWalletAddress: d.from, tokenContractAddress: d.token } } } },
      { created: { resource: encode(note), witnessData: { TokenTransferPersistent: {
        receiverDiscoveryPublicKey: key(d.to.discovery), receiverEncryptionPublicKey: key(d.to.encryption), receiverAuthorizationVerifyingKey: key(d.to.authority), tokenContractAddress: d.token } } } },
    ],
  });
  return { root, body };
}

/** The Permit2 message: this token, exactly this amount, only AnomaPay's contract, only this deposit, for 15 minutes. */
export function permitTyped(p: { token: string; units: bigint; root: `0x${string}`; nonce: Uint8Array; deadline: number }): TypedDataDefinition {
  return {
    domain: { name: "Permit2", chainId: 56, verifyingContract: PERMIT2 }, primaryType: "PermitWitnessTransferFrom",
    types: {
      PermitWitnessTransferFrom: [{ name: "permitted", type: "TokenPermissions" }, { name: "spender", type: "address" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }, { name: "witness", type: "Witness" }],
      TokenPermissions: [{ name: "token", type: "address" }, { name: "amount", type: "uint256" }], Witness: [{ name: "actionTreeRoot", type: "bytes32" }],
    },
    message: { permitted: { token: p.token as `0x${string}`, amount: p.units }, spender: ANOMA_FORWARDER, nonce: BigInt(`0x${Buffer.from(p.nonce).toString("hex")}`), deadline: BigInt(p.deadline), witness: { actionTreeRoot: p.root } },
  } as TypedDataDefinition;
}
export const newPermit = () => ({ nonce: new Uint8Array(randomBytes(32)), deadline: Math.floor(Date.now() / 1000) + PERMIT_SECONDS });

// ---------- the service ----------

const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

/** BNB Chain's settings, checked against the contract this code was written for. */
export async function anomaConfig(): Promise<{ logic: string; tokens: string[] }> {
  const r = await pjson<{ configurations: { chainId: number; chain: string; enabled: boolean; forwarderAddress: string; transferLogicVerifyingKey: string; tokens: { address: string }[] }[] }>("AnomaPay", `${API}/configuration/all`);
  const c = r.configurations?.find((x) => x.chainId === 56);
  if (!c?.enabled) throw new Error("AnomaPay is not taking BNB Chain deposits right now.");
  if (c.forwarderAddress.toLowerCase() !== ANOMA_FORWARDER || !/^[0-9a-f]{64}$/.test(c.transferLogicVerifyingKey)) throw new Error("AnomaPay changed its contracts, so Warhol has to check them before sending there again. Nothing was sent.");
  return { logic: c.transferLogicVerifyingKey, tokens: c.tokens.map((t) => t.address.toLowerCase()) };
}

/** What AnomaPay would charge, in token units. Asked with made-up keys and no signature, so it learns nothing about the send. */
export async function depositFee(token: string, units: bigint, from: string, logic: string): Promise<bigint> {
  const pub = () => Uint8Array.from([2, ...hex("79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798")]);
  const to = { address: "", authority: pub(), discovery: pub(), encryption: pub(), nkCommitment: new Uint8Array(randomBytes(32)) };
  const transaction = buildDeposit({ token, units, from, to, logic }).body({ ...newPermit(), signature: new Uint8Array(65) });
  const r = await pjson<{ baseFee: string; percentageFee: string }>("AnomaPay", `${API}/transactions/bsc/estimate-fee`, post({ feeToken: token, transaction }));
  return BigInt(r.baseFee) + BigInt(r.percentageFee);
}

export async function submitDeposit(body: unknown): Promise<string> {
  const r = await pjson<{ requestId?: string }>("AnomaPay", `${API}/transactions/bsc`, post(body));
  if (!r.requestId) throw new Error("AnomaPay didn't take the deposit.");
  return r.requestId;
}

export type AnomaResult = { state: "waiting" | "paid" | "failed"; hash: string | null; error: string | null };
export async function depositResult(id: string): Promise<AnomaResult> {
  const r = await pjson<{ status: string; transactionHash: string | null; error?: string | null }>("AnomaPay", `${API}/transactions/${encodeURIComponent(id)}`);
  const h = r.transactionHash ? `0x${r.transactionHash.replace(/^0x/, "")}` : null;
  // only a clear "failed" counts as failed: any status this code doesn't know keeps being followed
  if (/^(failed|rejected|error)$/i.test(r.status)) return { state: "failed", hash: h, error: r.error ?? null };
  return { state: h && /^(success|succeeded|completed|confirmed|finalized)$/i.test(r.status) ? "paid" : "waiting", hash: h, error: null };
}
