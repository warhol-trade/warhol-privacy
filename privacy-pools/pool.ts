/** Privacy Pools v2 on BNB Chain with the published SDK (@0xbow/privacy-pools-v2-sdk). Used by cli.ts and test.ts. */
import { DEFAULT_CIRCUIT_MANIFEST, CryptoService, PoolSessionBuilder } from "@0xbow/privacy-pools-v2-sdk";
import { createPublicClient, createWalletClient, http, isAddress, parseAbi, keccak256, toHex, type Account, type Hex } from "viem";
import { bsc } from "viem/chains";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path"; import { keystoreLeaves, rootOf, type Leaves } from "./keystore";

/** 0xbow's contracts on BNB Chain. The SDK's own list only has Sepolia, so they are passed in. */
export const BNB = {
  poolAddress: "0x0Eb42804BF897662aF851370eaeAdcDBEC1b97ed", entrypointAddress: "0xca1e072236D231130059eeA6Bfceb7F4e9a1F0C3",
  keystoreAddress: "0x6E463391c79b7e1A88eF26E0B023f9A6C9938a71", aspRegistryAddress: "0x259C0BEa1d783c202509BD3b2688d23b8AEf58B0",
  relaySwapsAddress: "0xd0395c08DD8eA7671a7A65bDca8E473e8E8260a8",
} as const;
export const NATIVE = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE" as const;
const RELAYER = "https://relayer-v2-prod-149184580131.us-east1.run.app", ASP = "https://api-v2.0xbow.io";
const FILES: [string, (name: string) => string][] = [
  ["wasm", (n) => `${n}/${n}_js/${n}.wasm`], ["provingKey", (n) => `${n}/groth16_pkey.zkey`], ["verificationKey", (n) => `${n}/groth16_vkey.json`],
];
const GATEWAYS = ["https://gateway.pinata.cloud/ipfs", "https://ipfs.io/ipfs", "https://dweb.link/ipfs"];

/**
 * The proving files, downloaded once and checked against the hashes pinned in the SDK. Done here because SDK 1.1.0's own
 * downloader refuses its own list (the list's hashes have no 0x, its validation wants one).
 */
export async function circuits(dir: string, names = ["deposit", "ragequit"]) {
  mkdirSync(dir, { recursive: true });
  await Promise.all(names.flatMap((name) => FILES.map(async ([kind, file]) => {
    const pin = (DEFAULT_CIRCUIT_MANIFEST as Record<string, Record<string, string>>)[name], want = pin[`${kind}Sha256`], at = join(dir, file(name));
    const good = (b: Uint8Array) => createHash("sha256").update(b).digest("hex") === want;
    if (existsSync(at) && good(readFileSync(at))) return;
    for (const g of GATEWAYS) {
      const b = await fetch(`${g}/${pin[kind]}`, { signal: AbortSignal.timeout(60_000) }).then(async (r) => (r.ok ? new Uint8Array(await r.arrayBuffer()) : null), () => null);
      if (b && good(b)) { mkdirSync(dirname(at), { recursive: true }); writeFileSync(at, b); return; }
    }
    throw new Error(`Couldn't download the ${name} proving file with the right hash. Try again.`);
  })));
  return dir;
}

/** The pool keys come from one wallet signature, so the same wallet can always make them again. Whoever has this
 *  signature can see and spend the private balance: it is never shown or stored. */
export async function poolKeys(account: Account) {
  const addressHash = keccak256(account.address.toLowerCase() as Hex);
  const signature = await account.signTypedData!({
    domain: { name: "Warhol Privacy Pools", version: "1", chainId: 56 }, primaryType: "PoolKeys",
    types: { PoolKeys: [{ name: "statement", type: "string" }, { name: "addressHash", type: "bytes32" }] },
    message: { statement: "Make my Privacy Pools keys. Only sign this in Warhol: whoever has this signature can spend my private balance.", addressHash },
  });
  const m = new CryptoService().deriveKeysFromSignature({ signature, signerAddress: account.address, revocableKeyIndex: "0x0", addressHash });
  return { ...m, revocableKeyIndex: "0x0" as Hex };
}

export type PoolNote = { commitment: string; value: string; tokenId: string; status: string; label: string; createdAtBlock?: string; txHash?: string };
export type Quote = { net: bigint; fee: bigint; to: Hex; relayer: string; inputs: number; option: never };
type Session = Awaited<ReturnType<typeof PoolSessionBuilder.create>>;
export type Pool = { session: Session; notes: () => Promise<PoolNote[]>; deposit: (token: Hex, units: bigint) => Promise<{ hash: string; commitment: string }>; exit: (commitment: Hex) => Promise<string>; quote: (token: Hex, units: bigint, to: Hex) => Promise<Quote>; withdraw: (q: Quote) => Promise<string>; sync: () => Promise<void>; save: () => Promise<void>; file: string };

/** Both trees a proof needs, ready to hand to a session: every registered wallet, and (for a withdrawal) every note in the
 *  pool. The notes come from 0xbow's service and count only if the pool itself knows their root. */
export async function trees(rpcUrl: string, dir: string, withNotes: boolean): Promise<{ keystore: Leaves; state?: Leaves }> {
  mkdirSync(dir, { recursive: true });
  const cache = join(dir, "keystore.json"); if (!existsSync(cache)) writeFileSync(cache, readFileSync(join(import.meta.dirname, "keystore-snapshot.json"))); // a head start; checked against the chain like the rest
  const c = createPublicClient({ chain: bsc, transport: http(rpcUrl) }), keystore = keystoreLeaves(cache);
  if (!withNotes) return { keystore: await keystore };
  const head = await c.getBlockNumber(), j = await fetch(`${ASP}/56/public/mt-leaves`, { signal: AbortSignal.timeout(20_000) }).then((r) => r.json()) as { stateTreeLeaves: string[] };
  const leaves = j.stateTreeLeaves.map((x) => toHex(BigInt(x), { size: 32 }));
  if (!(await c.readContract({ address: BNB.poolAddress, abi: parseAbi(["function isKnownRoot(uint256) view returns (bool)"]), functionName: "isKnownRoot", args: [rootOf(leaves)] }))) throw new Error("0xbow's list of notes doesn't match the pool right now. Nothing was sent. Try again in a few minutes.");
  return { keystore: await keystore, state: { toBlock: head, leaves } };
}

/** A session whose notes live in one encrypted file. The SDK keeps notes in memory, so saving is done here. */
export async function openPool(account: Account, rpcUrl: string, dir: string, circuitDir: string, fromBlock?: bigint, seed: { keystore?: Leaves; state?: Leaves } = {}): Promise<Pool> {
  const keys = await poolKeys(account), session = await PoolSessionBuilder.create({
    chainId: 56, rpcUrl, ownerAddress: account.address, deployment: BNB, protocolKeys: keys as never, aspUrl: ASP,
    relayers: [{ url: RELAYER, name: "0xbow", chainId: 56, chainType: "evm", status: "active", address: "0x9e2f1B234953F46c6091636290E9035618EA3C07", processorAddress: "0x01a8Fa4dbb60187aD8d3c3d08E7Fb8C14198A461" }], circuitArtifactsDir: await circuits(circuitDir),
    walletInteractor: { type: "viem", walletClient: createWalletClient({ account, chain: bsc, transport: http(rpcUrl) }) },
    ...(fromBlock ? { deploymentBlock: toHex(fromBlock) } : {}), ...(seed.keystore ? { keystoreLeafCacheSeed: seed.keystore } : {}), ...(seed.state ? { stateLeafCacheSeed: seed.state } : {}),
  } as never);
  const secret = Buffer.from(hkdfSync("sha256", Buffer.from(String(keys.privateNullifyingKey).slice(2), "hex"), account.address.toLowerCase(), "warhol-privacy-pools/notes", 32));
  const file = join(dir, `notes-${account.address.toLowerCase()}.sealed`);
  const write = (path: string, data: unknown) => {
    mkdirSync(dir, { recursive: true });
    const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", secret, iv), body = Buffer.concat([c.update(JSON.stringify(data, (_k, v) => (typeof v === "bigint" ? { $big: v.toString() } : v))), c.final()]);
    writeFileSync(`${path}.new`, Buffer.concat([iv, c.getAuthTag(), body]), { mode: 0o600 }); renameSync(`${path}.new`, path); // never a half-written file
  };
  const read = (path: string) => {
    const b = readFileSync(path), d = createDecipheriv("aes-256-gcm", secret, b.subarray(0, 12)); d.setAuthTag(b.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]).toString(), (_k, v) => (v && typeof v === "object" && "$big" in v ? BigInt(v.$big) : v));
  };
  if (existsSync(file)) await session.importAccount(read(file));
  const save = async () => write(file, await session.exportAccount());
  const notes = async () => (await session.exportAccount()).notes as unknown as PoolNote[];
  return {
    session, file, save, notes,
    /** Bring the notes up to date with the chain. It also finds notes this file has lost: the wallet's keys can read them. */
    async sync() { await session.discoverNotes(); await save(); },
    async deposit(token, units) {
      const p = await session.prepareDeposit({ tokenId: token, value: toHex(units) } as never), commitment = String(p.pendingNote.commitment);
      // the note is the only claim on the money: it is on disk before anything is sent, and stays there if this stops half way
      const pending = join(dir, `pending-${commitment.slice(2, 14)}.sealed`); write(pending, p.pendingNote);
      const r = await session.executeDeposit(p);
      if (!r.status) { rmSync(pending); throw new Error("The pool refused the deposit. No money moved."); }
      if ((await notes()).some((n) => n.commitment === commitment)) { await save(); rmSync(pending); }
      return { hash: String(r.txHash), commitment };
    },
    /** Take a deposit back to the wallet it came from. Public, needs nobody's approval. */
    async exit(commitment) {
      const r = await session.rageQuit({ commitment } as never);
      if (!r.status) throw new Error("The pool refused. Your money is still in it.");
      await save(); return String(r.txHash);
    },
    /** What a private withdrawal would cost. `units` is what the recipient gets; the relayer's fee comes on top. */
    async quote(token, units, to) {
      if (!isAddress(to)) throw new Error(`${to} isn't an address.`);
      if (to.toLowerCase() === account.address.toLowerCase()) throw new Error("That is the wallet the deposit came from, so paying it would link the two. Use a new address.");
      const mine = (await notes()).filter((n) => n.status === "ACTIVE" && n.tokenId.toLowerCase() === token.toLowerCase()).sort((a, b) => Number(BigInt(b.value) - BigInt(a.value)));
      const used: PoolNote[] = []; let sum = 0n;
      for (const n of mine) { if (sum > units || used.length === 5) break; used.push(n); sum += BigInt(n.value); }
      if (sum <= units) throw new Error(`Not enough approved money in the pool: ${sum} of the smallest units are ready in up to 5 notes. A new deposit has to be approved by 0xbow first.`);
      await circuits(circuitDir, [`transact_${used.length}x${new Set(used.map((n) => n.label)).size}`]);
      const p = await session.prepareWithdraw({ inputCommitments: used.map((n) => n.commitment), amount: toHex(units), tokenId: token, recipientAddress: to } as never);
      const o = p.relayerOptions[0]; if (!o) throw new Error("No relayer answered with a price. Nothing was sent. Try again later.");
      return { net: units, fee: BigInt(o.selectedQuote.quote.feeAmount as string), to, relayer: o.selectedQuote.relayerInfo.name, inputs: used.length, option: o as never };
    },
    async withdraw(q) {
      const r = await session.relayWithdraw(q.option);
      if (!r.status) throw new Error("The pool refused the withdrawal. Your money is still in it.");
      await save(); return String(r.txHash);
    },
  };
}
