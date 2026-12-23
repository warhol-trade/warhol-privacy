/**
 * Privacy Pools v2 on BNB Chain from the command line.
 *   PRIVATE_KEY=0x… npx tsx cli.ts status
 *   PRIVATE_KEY=0x… npx tsx cli.ts register            two transactions, once per wallet
 *   PRIVATE_KEY=0x… npx tsx cli.ts deposit 0.02 [--yes] BNB into the pool (the pool's minimum is 0.02)
 *   PRIVATE_KEY=0x… npx tsx cli.ts withdraw 0.01 0xNew… [--yes]
 *                                                      pay any address privately from an approved deposit, through 0xbow's relayer
 *   PRIVATE_KEY=0x… npx tsx cli.ts exit <commitment> [--yes]
 *                                                      take a deposit back, in public, without waiting for approval
 * Without --yes, deposit, withdraw and exit only say what they would do.
 */
import { join } from "node:path"; import { formatEther, parseEther, type Hex } from "viem"; import { privateKeyToAccount } from "viem/accounts";
import { NATIVE, openPool, trees } from "./pool";
const [cmd = "status", arg, to] = process.argv.slice(2).filter((a) => a !== "--yes"), yes = process.argv.includes("--yes"), key = process.env.PRIVATE_KEY as Hex | undefined;
if (!key) { console.error("Set PRIVATE_KEY in the environment (never in a file that gets shared)."); process.exit(1); }
for (const e of ["uncaughtException", "unhandledRejection"]) process.on(e, (x: Error) => { console.error(x?.message ?? x); process.exit(1); });
const me = privateKeyToAccount(key), here = import.meta.dirname;
const rpc = process.env.RPC_URL ?? "https://bsc-rpc.publicnode.com", notesDir = join(here, ".notes");
const proving = cmd === "withdraw" || (cmd === "exit" && yes); if (proving) console.log("Reading the pool's history (up to a few minutes when free nodes are busy)…");
const pool = await openPool(me, rpc, notesDir, join(here, ".circuits"), process.env.FROM_BLOCK ? BigInt(process.env.FROM_BLOCK) : undefined, proving ? await trees(rpc, notesDir, cmd === "withdraw") : {}), s = pool.session;
const tx = (h: string) => `https://bscscan.com/tx/${h}`;
if (cmd === "status") {
  await pool.sync().catch((e) => console.log(`(Showing what was saved here: ${(e as Error).message.slice(0, 120)})`));
  console.log(`${me.address}: ${(await s.isKeystoreRegistered()) ? "registered" : "not registered yet (run register)"}`);
  for (const n of await pool.notes()) console.log(`${formatEther(BigInt(n.value))} ${n.tokenId.toLowerCase() === NATIVE.toLowerCase() ? "BNB" : n.tokenId}  ${n.status}  ${n.commitment}`);
} else if (cmd === "register") {
  console.log((await s.isKeystoreRegistered()) ? "Already registered." : JSON.stringify(await s.registerKeystore(), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
} else if (cmd === "deposit" && Number(arg) > 0) {
  if (!yes) console.log(`Would put ${arg} BNB from ${me.address} into the pool. Everyone can see this deposit; a later private withdrawal isn't tied to it on chain. Add --yes to do it.`);
  else { const r = await pool.deposit(NATIVE, parseEther(arg)); console.log(`Deposited. ${tx(r.hash)}\nNote ${r.commitment}, saved encrypted in ${pool.file}`); }
} else if (cmd === "exit" && arg) {
  if (!yes) console.log(`Would take note ${arg} back to ${me.address}, in full and in public: everyone will see it was yours. Add --yes to do it.`);
  else console.log(`Back in your wallet. ${tx(await pool.exit(arg as Hex))}`);
} else if (cmd === "withdraw" && Number(arg) > 0 && to) {
  await pool.sync(); const q = await pool.quote(NATIVE, parseEther(arg), to as Hex);
  const line = `${formatEther(q.net)} BNB to ${q.to}, plus a ${formatEther(q.fee)} BNB fee to ${q.relayer}'s relayer. Everyone sees that address paid by the pool; nobody sees it came from you. Unusual amounts and paying out soon after depositing make guessing easier.`;
  if (!yes) console.log(`Would send ${line} Add --yes to do it.`);
  else if (q.fee * 4n > q.net) { console.error(`Not sent: the fee (${formatEther(q.fee)} BNB) is over a quarter of the amount.`); process.exit(1); }
  else console.log(`Sent ${line}\n${tx(await pool.withdraw(q))}`);
} else { console.error("Use: status, register, deposit <BNB>, withdraw <BNB> <address>, exit <commitment>"); process.exit(1); }
process.exit(0);
