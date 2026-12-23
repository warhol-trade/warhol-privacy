/**
 * The whole deposit against 0xbow's real contracts on a BNB Chain fork: keys, registration, proof, deposit, note.
 *   FORK_RPC=http://127.0.0.1:8546 npx tsx test.ts
 */
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { createPublicClient, createTestClient, encodeFunctionData, http, parseAbi, parseEther, toHex, type Hex } from "viem"; import { generatePrivateKey, privateKeyToAccount } from "viem/accounts"; import { bsc } from "viem/chains";
import { BNB, NATIVE, openPool, poolKeys } from "./pool"; import { poseidon, rootOf } from "./keystore";
const rpc = process.env.FORK_RPC ?? "http://127.0.0.1:8546"; let n = 0, bad = 0;
const ok = (name: string, pass: boolean, got: unknown = "") => { n++; if (!pass) bad++; console.log(pass ? "PASS" : "FAIL", name, got === "" ? "" : `| ${String(got).slice(0, 220)}`); };
const pc = createPublicClient({ chain: bsc, transport: http(rpc) }), tc = createTestClient({ mode: "anvil", chain: bsc, transport: http(rpc) });
if (!String(await pc.request({ method: "web3_clientVersion" as never })).startsWith("anvil")) throw new Error("test.ts only runs on a fork");
const me = privateKeyToAccount(generatePrivateKey()), dir = mkdtempSync(join(tmpdir(), "pp-"));
try {
  await tc.setBalance({ address: me.address, value: parseEther("1") });
  const [a, b] = [await poolKeys(me), await poolKeys(me)];
  ok("the same wallet always makes the same pool keys", JSON.stringify(a) === JSON.stringify(b));
  const circuitDir = process.env.CIRCUITS ?? join(import.meta.dirname, ".circuits"), block = await pc.getBlockNumber();
  const pool = await openPool(me, rpc, dir, circuitDir, block), s = pool.session;
  ok("a new wallet isn't registered", !(await s.isKeystoreRegistered()));
  const reg = await s.prepareRegisterKeystore();
  for (const tx of [reg.keystoreCalldata, reg.viewingKeyCalldata]) if (tx) { ok("registration goes to 0xbow's keystore", tx.to.toLowerCase() === BNB.keystoreAddress.toLowerCase()); await tc.impersonateAccount({ address: me.address }); const h = await pc.request({ method: "eth_sendTransaction" as never, params: [{ from: me.address, to: tx.to, data: tx.data }] as never }); ok("registration went through", (await pc.waitForTransactionReceipt({ hash: h as never })).status === "success"); }
  ok("the wallet is registered", await s.isKeystoreRegistered());
  const before = await pc.getBalance({ address: BNB.poolAddress }), value = parseEther("0.05");
  let low = ""; try { await s.prepareDeposit({ tokenId: NATIVE, value: `0x${parseEther("0.001").toString(16)}` } as never); } catch (e) { low = (e as Error).name + " " + (e as Error).message; }
  ok("a deposit under the pool's minimum is refused before anything is sent", /minimum/i.test(low), low);
  const r = await pool.deposit(NATIVE, value);
  ok("the proof is made here and the pool's own verifier accepts the deposit", (await pc.getTransactionReceipt({ hash: r.hash as never })).status === "success", r.hash);
  const got = (await pc.getBalance({ address: BNB.poolAddress })) - before; ok("exactly that much BNB is in the pool", got === value, got);
  const files = readdirSync(dir), raw = files.map((f) => readFileSync(join(dir, f), "latin1")).join("");
  ok("one encrypted notes file is left, readable only by this user", files.length === 1 && !/commitment|noteSecret|0x/.test(raw) && (statSync(join(dir, files[0])).mode & 0o077) === 0, files);
  const again = await openPool(me, rpc, dir, circuitDir, block), notes = await again.notes();
  ok("a new start finds the same note and amount", notes.length === 1 && String(notes[0].commitment) === r.commitment && BigInt(notes[0].value) === value, notes.length);
  const thief = privateKeyToAccount(generatePrivateKey()); copyFileSync(join(dir, files[0]), join(dir, `notes-${thief.address.toLowerCase()}.sealed`));
  ok("another wallet can't open the file", await openPool(thief, rpc, dir, circuitDir, block).then(() => false, () => true));
  // Taking it back needs every wallet ever registered: the list rebuilt from free nodes, plus what this fork added.
  const cache = process.env.KEYSTORE_CACHE ?? join(import.meta.dirname, "keystore-snapshot.json"), keystore = JSON.parse(readFileSync(cache, "utf8"));
  const seed = { keystore: { toBlock: BigInt(keystore.toBlock), leaves: keystore.leaves } };
  const p2 = await openPool(me, rpc, dir, circuitDir, block, seed);
  const had = await pc.getBalance({ address: me.address });
  const hash = await p2.exit(r.commitment as Hex), rc = await pc.getTransactionReceipt({ hash: hash as Hex });
  const back = (await pc.getBalance({ address: me.address })) - had + rc.gasUsed * rc.effectiveGasPrice;
  ok("a deposit can be taken back in full without anyone's approval", back === value, back);
  ok("the note is marked as gone", (await p2.notes())[0].status.startsWith("EXIT"), (await p2.notes())[0].status);
  ok("it can't be taken back twice", await p2.exit(r.commitment as Hex).then(() => false, () => true));
  // Paying someone privately. On this fork the test plays 0xbow's approver for its own deposit; proofs, contracts and the relayer's price are real.
  const real = globalThis.fetch, published = await real("https://api-v2.0xbow.io/56/public/mt-leaves").then((x) => x.json()) as { aspLeaves: string[]; stateTreeLeaves: string[] };
  const two = await pool.deposit(NATIVE, value), note = (await pool.notes()).find((x) => x.commitment === two.commitment)!;
  const approved = [...published.aspLeaves, BigInt(poseidon.F.toObject(poseidon([BigInt(note.label)]))).toString()], registry = parseAbi(["function latestASPRoot() view returns (uint256)"]);
  const now = await pc.readContract({ address: BNB.aspRegistryAddress, abi: registry, functionName: "latestASPRoot" });
  const { accessList } = await pc.request({ method: "eth_createAccessList" as never, params: [{ to: BNB.aspRegistryAddress, data: encodeFunctionData({ abi: registry }) }, "latest"] as never }) as unknown as { accessList: { address: Hex; storageKeys: Hex[] }[] };
  for (const a of accessList) for (const k of a.storageKeys) if (BigInt((await pc.getStorageAt({ address: a.address, slot: k })) ?? 0) === now) await tc.setStorageAt({ address: a.address, index: k, value: toHex(rootOf(approved.map((x) => toHex(BigInt(x)))), { size: 32 }) });
  ok("(test setup) the fork's approved list has this deposit", (await pc.readContract({ address: BNB.aspRegistryAddress, abi: registry, functionName: "latestASPRoot" })) !== now);
  const forkBase = ((await pc.request({ method: "anvil_nodeInfo" as never })) as { forkConfig: { forkBlockNumber: number } }).forkConfig.forkBlockNumber;
  let sent = ""; globalThis.fetch = (async (u: string | URL | Request, o?: RequestInit) => {
    const url = String(u instanceof Request ? u.url : u);
    if (url.includes("/association-set/leaves")) return Response.json({ leaves: approved });
    if (url.includes("/event-snapshot/")) { const j = await real(u as string, o).then((x) => x.text()); return new Response(j.replace(/("snapshotBlockNumber"\s*:\s*"?)\d+/g, `$1${block}`), { headers: { "content-type": "application/json" } }); } // the live one has moved past this fork and would hide its deposits
    if (url.includes("/v1/relay/")) { sent = String(o?.body ?? (u instanceof Request ? await u.text() : "")); return Response.json({ message: "stopped by the test" }, { status: 400 }); } // nothing leaves for the real relayer
    return real(u as string, o);
  }) as typeof fetch;
  const p3 = await openPool(me, rpc, dir, circuitDir, block, { ...seed, state: { toBlock: BigInt(forkBase), leaves: published.stateTreeLeaves.map((x) => toHex(BigInt(x), { size: 32 })) } });
  await p3.sync().catch((e) => console.log("sync:", String((e as Error).message).slice(0, 160)));
  ok("the new deposit is ready to spend", (await p3.notes()).some((x) => x.commitment === two.commitment && x.status === "ACTIVE"), JSON.stringify((await p3.notes()).map((x) => x.status)));
  const friend = privateKeyToAccount(generatePrivateKey()).address, part = parseEther("0.02");
  ok("paying the depositing wallet itself is refused, since it links the two", await p3.quote(NATIVE, part, me.address).then(() => false, (e) => /link/.test(e.message)));
  ok("more than the deposit is refused", await p3.quote(NATIVE, value, friend).then(() => false, (e) => /Not enough/.test(e.message)));
  const q = await p3.quote(NATIVE, part, friend); ok("0xbow's live relayer quotes a small fee", q.fee > 0n && q.fee < part / 4n && q.net === part, `${q.fee} on ${q.net}`);
  await p3.withdraw(q).catch(() => {}); ok("what the relayer is sent names the recipient and never the depositor", sent.length > 500 && sent.toLowerCase().includes(friend.slice(2).toLowerCase()) && !sent.toLowerCase().includes(me.address.slice(2).toLowerCase()), `${sent.length} characters`);
  const w = await p3.session.prepareWithdraw({ inputCommitments: [two.commitment], amount: toHex(part), tokenId: NATIVE, recipientAddress: friend, processorAddress: me.address } as never), poolHad = await pc.getBalance({ address: BNB.poolAddress });
  const wh = await pc.request({ method: "eth_sendTransaction" as never, params: [{ from: me.address, to: w.transactTx.to, data: w.transactTx.data }] as never }), wr = await pc.waitForTransactionReceipt({ hash: wh as never });
  const left = poolHad - (await pc.getBalance({ address: BNB.poolAddress })); ok("the pool's own verifier accepts the private withdrawal proof and pays exactly that much", wr.status === "success" && left === part, left);
  ok("the same note can't be spent twice", await pc.call({ account: me.address, to: w.transactTx.to as Hex, data: w.transactTx.data as Hex }).then(() => false, () => true));
  globalThis.fetch = real;
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(bad ? `${bad} of ${n} FAILED` : `all ${n} passed`); process.exit(bad ? 1 : 0);
