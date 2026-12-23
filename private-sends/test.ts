/**
 * Private routes, without a database or money:
 *   npm test          address checks and deposit/quote tampering, offline after one order
 * It opens Hinkal sessions with a throwaway key and asks for real orders and quotes, but never signs a transaction.
 */
import assert from "node:assert/strict";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Hex } from "viem";
import * as hk from "./src/hinkal";
import * as near from "./src/near-intents";
import { decodeZcash } from "./src/zcash";

let n = 0;
const ok = (name: string, c: unknown) => { assert.ok(c, name); n++; console.log(`  ok       ${name}`); };
const refuses = (name: string, f: () => unknown, re: RegExp) => { assert.throws(f, re, name); n++; console.log(`  refused  ${name}`); };
const USDT = "0x55d398326f99059fF775485246999027B3197955", USDC = "0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d";
const me = privateKeyToAccount(generatePrivateKey()), to = privateKeyToAccount(generatePrivateKey()).address;
const sign = (message: string) => me.signMessage({ message });

console.log("Zcash addresses");
const U1 = "u1l8xunezsvhq8fgzfl7404m450nwnd76zshscn6nfys7vyz2ywyh4cc5daaq0c7q2su5lqfh23sp7fkf3kt27ve5948mzpfdvckzaect2jtte308mkwlycj2u0eac077wu70vqcetkxf";
const T1 = "t1Hsc1LR8yKnbbe3twRp88p6vFfC5t7DLbs";
ok("unified address is shielded", decodeZcash(U1).shielded);
ok("t-address is not shielded", !decodeZcash(T1).shielded);
refuses("unified address with one wrong letter", () => decodeZcash(U1.replace("nezs", "nezq")), /letter is wrong/);
refuses("t-address with one wrong letter", () => decodeZcash(T1.replace("Hsc", "Hsd")), /letter is wrong/);
refuses("Sapling address", () => decodeZcash("zs1z7rejlpsa98s2rrrfkwmaxu53e4ue0ulcrw0h4x5g8jl04tak0d3mm47vdtahatqrlkngh9sly"), /starts with u1/);
refuses("an EVM address", () => decodeZcash(to), /doesn't check out/);

console.log("AnomaPay");
{
  const A = await import("./src/anoma"), { createHash } = await import("node:crypto"), { railFor } = await import("./src/routes");
  const { generatePrivateKey: gen, privateKeyToAccount: acct } = await import("viem/accounts");
  const V = JSON.parse((await import("node:fs")).readFileSync(new URL("./fixtures/anoma-vectors.json", import.meta.url), "utf8")) as { v: number; to: string; from: string; units: string; root: string; authKey: string }[];
  const USDT = "0x55d398326f99059ff775485246999027b3197955", logic = "bcab4a348e091a47923a602d09d79077ff8a31f227355c9acdf628b6900db9f3";
  const made = V.map((v) => { let n = 0; return A.buildDeposit({ token: USDT, units: BigInt(v.units), from: v.from, to: A.decodeAnoma(v.to), logic, random: (l) => new Uint8Array(createHash("sha256").update(`v${v.v}-${n++}`).digest()).slice(0, l) }); });
  ok("20 deposits hash the same as Anoma's own library", V.length === 20 && V.every((v, i) => made[i].root === `0x${v.root}`));
  const body = made[0].body({ nonce: new Uint8Array(32), deadline: 1, signature: new Uint8Array(65) }) as any;
  ok("keys are written the way Anoma's library writes them", body.resources[1].created.witnessData.TokenTransferPersistent.receiverAuthorizationVerifyingKey === V[0].authKey);
  ok("an AnomaPay address picks the AnomaPay route, a Solana one doesn't", V.every((v) => railFor(v.to) === "anoma") && railFor("So11111111111111111111111111111111111111112") === null);
  const no = (x: string) => { try { A.decodeAnoma(x); return false; } catch { return true; } }, t = V[0].to;
  ok("any one wrong letter in the address is caught", [...t].every((c, i) => no(t.slice(0, i) + (c === "z" ? "y" : "z") + t.slice(i + 1))) && no(t.slice(1)) && no(t.slice(0, -1)));
  const cfg = await A.anomaConfig(), w = acct(gen()), units = 10n * 10n ** 18n;
  ok("live: BNB Chain is on and takes USDT", cfg.tokens.includes(USDT));
  ok("live: the deposit fee is zero", (await A.depositFee(USDT, units, w.address, cfg.logic)) === 0n);
  const d = A.buildDeposit({ token: USDT, units, from: w.address, to: A.decodeAnoma(t), logic: cfg.logic }), permit = A.newPermit();
  const sig = await w.signTypedData(A.permitTyped({ token: USDT, units, root: d.root, ...permit }) as any);
  const id = await A.submitDeposit(d.body({ ...permit, signature: new Uint8Array(Buffer.from(sig.slice(2), "hex")) }));
  let r = await A.depositResult(id); for (let i = 0; i < 20 && r.state === "waiting"; i++) { await new Promise((x) => setTimeout(x, 1000)); r = await A.depositResult(id); }
  ok("live: AnomaPay reads the whole deposit and stops only at the missing approval of an empty wallet", r.state === "failed" && /allowance to Permit2/.test(r.error ?? ""), r.error ?? r.state);
}

console.log("Hinkal");
const read = await hk.openSession(me.address, sign, "read");
const TEN = 10n ** 19n;
const quoted = await hk.sendFee(read, USDT, TEN);
ok(`read session quotes the fee: ${Number(quoted) / 1e18} USDT on 10`, quoted > 0n && quoted < 10n ** 18n);
ok("a read session's message never consents to transactions", !/submit transactions/.test(hk.sessionMessage("a", "b", false)));
const order = await hk.openSession(me.address, sign, "order");
const o = await hk.createOrder(order, { token: USDT, to, units: TEN });
ok(`order matches the quote: pay ${Number(o.amountIn) / 1e18}, fee ${Number(o.fee) / 1e18}`, o.amountIn === TEN + o.fee && o.fee <= (quoted * 125n) / 100n);
ok("read session follows the order", (await hk.orderStatus(read, o.orderId)).status === "processing");
const want = { token: USDT, amountIn: o.amountIn, orderId: o.orderId, recipient: to };
const tx = { to: hk.HINKAL_BNB, data: o.data, value: 0n };
ok("the real deposit passes", hk.checkDeposit(tx, want) === undefined);
const swap = (a: string, b: string) => ({ ...tx, data: o.data.replace(a, b) as Hex });
refuses("deposit to another contract", () => hk.checkDeposit({ ...tx, to: to }, want), /another contract/);
refuses("another function", () => hk.checkDeposit(swap(hk.DEPOSIT_SELECTOR, "0xa9059cbb"), want), /another action/);
refuses("another token", () => hk.checkDeposit(swap(USDT.slice(2).toLowerCase(), USDC.slice(2).toLowerCase()), want), /another token/);
const amt = o.amountIn.toString(16).padStart(64, "0");
refuses("a bigger amount", () => hk.checkDeposit(swap(amt, (o.amountIn * 2n).toString(16).padStart(64, "0")), want), /another amount/);
refuses("extra bytes at the end", () => hk.checkDeposit({ ...tx, data: `${o.data}${"00".repeat(32)}` }, want), /extra data/);
refuses("BNB attached to a USDT deposit", () => hk.checkDeposit({ ...tx, value: 1n }, want), /another BNB amount/);
refuses("someone else's order", () => hk.checkDeposit(tx, { ...want, orderId: "00000000-0000-0000-0000-000000000000" }), /another order/);
const b = await hk.createOrder(order, { token: hk.NATIVE, to, units: 10n ** 16n });
ok("BNB order: value equals the amount paid in", b.value === b.amountIn);

console.log("NEAR Intents to Zcash");
const a = (await near.bnbAsset(USDT))!, bnb = await near.bnbAsset(null);
ok("USDT and BNB on BNB Chain are payable", a && bnb);
const q = await near.zecQuote({ asset: a.assetId, units: 2n * TEN, to: U1, refundTo: me.address, dry: true });
ok(`20 USDT pays about ${q.amountOutFormatted} ZEC to a shielded address in ~${q.timeEstimate}s`, Number(q.amountOutFormatted) > 0);
const live = await near.zecQuote({ asset: a.assetId, units: 2n * TEN, to: U1, refundTo: me.address, dry: false });
ok("a live quote gives a 0x deposit address with no memo", /^0x/.test(live.depositAddress!));
ok("an unpaid deposit shows as pending", (await near.swapStatus(live.depositAddress!)).status === "PENDING_DEPOSIT");
const req = { dry: false, swapType: "EXACT_INPUT", originAsset: a.assetId, destinationAsset: near.ZEC, amount: "5", recipient: U1, recipientType: "DESTINATION_CHAIN", refundTo: me.address, refundType: "ORIGIN_CHAIN" };
const reply = (o = {}, quote = {}) => ({ quoteRequest: { ...req, ...o }, quote: { ...live, amountIn: "5", ...quote } });
ok("a matching reply passes", near.checkQuote(reply(), req) === undefined);
refuses("quote paying someone else", () => near.checkQuote(reply({ recipient: T1 }), req), /recipient/);
refuses("quote refunding someone else", () => near.checkQuote(reply({ refundTo: to }), req), /refundTo/);
refuses("quote for more money", () => near.checkQuote(reply({}, { amountIn: "6" }), req), /amount/);
refuses("public reply to a confidential request", () => near.checkQuote(reply(), { ...req, confidentiality: "basic" }), /not confidential/);
refuses("deposit that needs a memo", () => near.checkQuote(reply({}, { depositMemo: "x" }), req), /memo/);
console.log(`\n${n} checks passed`);
