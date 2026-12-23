/**
 * Every wallet registered in 0xbow's keystore, which a proof for taking money back needs. Free BNB Chain nodes don't keep
 * event logs that old, but some still answer "what was in this storage slot at block N". So: halve the block range wherever
 * the tree's root differs at the two ends until each change sits in a small window, read the logs of those windows only,
 * rebuild the tree, and accept it only if its root is the one on chain.
 */
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { LeanIMT } from "@zk-kit/lean-imt"; import { buildPoseidon } from "circomlibjs"; // both are what the SDK itself uses
import { decodeEventLog, parseAbi, toHex, type Hex } from "viem";
import { BNB } from "./pool";

/** ERC-7201 storage of the keystore's tree: its root, found by tracing a registration. */
const ROOT = "0xd7904822708f6928a6dec4844279bbaadb35de7dca8467240c2eea392971fc00", FIRST = 119_401_449, WINDOW = 90, BATCH = 20;
const EVENTS = parseAbi(["event LeafInserted(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)", "event LeafUpdated(uint256 _newLeaf, uint256 _root, uint256 _leafIndex)"]);
const STATE = "https://bsc-mainnet.public.blastapi.io", LOGS = "https://bsc-mainnet.gateway.tatum.io", SQD = "https://portal.sqd.dev/datasets/binance-mainnet/finalized-stream";
export type Leaves = { toBlock: bigint; leaves: Hex[] };
type Log = { topics: [Hex, ...Hex[]]; data: Hex; block: number; index: number };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One JSON-RPC body, with patience: free nodes answer "too many requests" often. */
async function ask<T>(url: string, calls: { method: string; params: unknown[] }[], tries = 12): Promise<T[]> {
  let why = "";
  for (let i = 0; i < tries; i++) {
    const body = calls.map((c, id) => ({ jsonrpc: "2.0", id, ...c }));
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(calls.length === 1 ? body[0] : body), signal: AbortSignal.timeout(10_000) }).then((x) => x.json());
      const all = (Array.isArray(r) ? r : [r]) as { id: number; result?: T; error?: { message: string } }[];
      if (all.length === calls.length && all.every((x) => x.result != null)) return all.sort((a, b) => a.id - b.id).map((x) => x.result!);
      why = all.find((x) => x.error)?.error?.message ?? "an incomplete answer";
    } catch (e) { why = (e as Error).message; }
    await sleep(700 * (i + 1));
  }
  throw new Error(`Couldn't read the pool's history: ${why}. Try again, or set ARCHIVE_RPC to a BNB Chain archive node.`);
}

export const poseidon = await buildPoseidon();
/** The keystore's logs in one small window. Two free sources, either of which may be busy; the root check judges the result. */
async function logsIn(a: number, b: number): Promise<Log[]> {
  const own = process.env.ARCHIVE_RPC;
  for (let i = 0; !own && i < 8; i++) {
    try {
      const r = await fetch(SQD, { method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(10_000), body: JSON.stringify({ type: "evm", fromBlock: a, toBlock: b, fields: { block: { number: true }, log: { topics: true, data: true, logIndex: true } }, logs: [{ address: [BNB.keystoreAddress.toLowerCase()] }] }) });
      const rows = r.status === 200 ? (await r.text()).trim().split("\n").map((l) => JSON.parse(l) as { header: { number: number }; logs?: { topics: Log["topics"]; data: Hex; logIndex: number }[] }) : [];
      if (rows.at(-1)?.header.number === b) return rows.flatMap((x) => (x.logs ?? []).map((l) => ({ topics: l.topics, data: l.data, block: x.header.number, index: l.logIndex }))); // it ends with the last block asked for, or it isn't complete
    } catch { /* busy: again */ }
    await sleep(500 + Math.random() * 800);
  }
  const [logs] = await ask<{ topics: Log["topics"]; data: Hex; blockNumber: Hex; logIndex: Hex }[]>(own ?? LOGS, [{ method: "eth_getLogs", params: [{ address: BNB.keystoreAddress, fromBlock: toHex(a), toBlock: toHex(b) }] }], 16);
  return logs.map((l) => ({ topics: l.topics, data: l.data, block: Number(l.blockNumber), index: Number(l.logIndex) }));
}

export const rootOf = (leaves: Hex[]) => new LeanIMT<bigint>((a, b) => poseidon.F.toObject(poseidon([a, b])) as bigint, leaves.map(BigInt)).root;

export async function keystoreLeaves(file: string): Promise<Leaves> {
  const old: Leaves = existsSync(file) ? ((j) => ({ toBlock: BigInt(j.toBlock), leaves: j.leaves }))(JSON.parse(readFileSync(file, "utf8"))) : { toBlock: BigInt(FIRST), leaves: [] };
  const batcher = process.env.ARCHIVE_RPC ?? STATE;
  const [head] = await ask<Hex>(batcher, [{ method: "eth_blockNumber", params: [] }]), end = Number(head) - 20, start = Number(old.toBlock);
  if (end <= start) return old;
  const half = `${file}.part`, part: { roots: [number, Hex][]; logs: Record<string, Log[]> } = existsSync(half) ? JSON.parse(readFileSync(half, "utf8")) : { roots: [], logs: {} };
  const seen = new Map(part.roots), keep = () => writeFileSync(half, JSON.stringify({ roots: [...seen], logs: part.logs })); // a try that hits a rate limit isn't wasted
  const roots = async (blocks: number[]) => {
    const need = [...new Set(blocks)].filter((b) => !seen.has(b));
    for (let i = 0; i < need.length; i += BATCH) {
      const some = need.slice(i, i + BATCH);
      (await ask<Hex>(batcher, some.map((b) => ({ method: "eth_getStorageAt", params: [BNB.keystoreAddress, ROOT, toHex(b)] })))).forEach((v, k) => seen.set(some[k], v));
      keep(); await sleep(500);
    }
  };
  await roots([start, end]);
  if (old.leaves.length && rootOf(old.leaves) !== BigInt(seen.get(start)!)) throw new Error(`${file} doesn't match the chain. Delete it and run this again.`);
  const known = [...seen.keys()].filter((b) => b >= start && b <= end).sort((x, y) => x - y);
  let open = known.slice(1).map((b, i) => [known[i], b] as [number, number]); const windows: [number, number][] = [];
  while (open.length) {
    open = open.filter(([a, b]) => { if (seen.get(a) === seen.get(b)) return false; if (b - a <= WINDOW) { windows.push([a + 1, b]); return false; } return true; });
    const mid = open.map(([a, b]) => (a + b) >> 1); await roots(mid);
    open = open.flatMap(([a, b], i) => [[a, mid[i]], [mid[i], b]] as [number, number][]);
  }
  const leaves = old.leaves.slice();
  const todo = windows.filter(([a, b]) => !part.logs[`${a}-${b}`]);
  await Promise.all([0, 1, 2].map(async () => { for (let w; (w = todo.shift()); keep()) part.logs[`${w[0]}-${w[1]}`] = await logsIn(...w); }));
  for (const [a, b] of windows.sort((x, y) => x[0] - y[0])) {
    for (const l of part.logs[`${a}-${b}`].sort((x, y) => x.block - y.block || x.index - y.index)) {
      let e; try { e = decodeEventLog({ abi: EVENTS, topics: l.topics, data: l.data }); } catch { continue; } // the keystore's other events
      leaves[Number(e.args._leafIndex)] = toHex(e.args._newLeaf, { size: 32 });
    }
  }
  if (leaves.includes(undefined as never) || Object.keys(leaves).length !== leaves.length || rootOf(leaves) !== BigInt(seen.get(end)!)) throw new Error("The rebuilt list of wallets doesn't match the root on chain, so it isn't used. Try again.");
  writeFileSync(`${file}.new`, JSON.stringify({ toBlock: end, leaves })); renameSync(`${file}.new`, file); rmSync(half, { force: true });
  return { toBlock: BigInt(end), leaves };
}
