import { createPublicClient, createWalletClient, custom, encodeAbiParameters, formatUnits, getAddress, http, isAddress, parseAbi, parseUnits, type Address, type Hex } from "viem";
import { bscTestnet } from "viem/chains";
import { ZamaSDK } from "@zama-fhe/sdk";
import { web } from "@zama-fhe/sdk/web";
import { createConfig } from "@zama-fhe/sdk/viem";
import { bscTestnet as fhe } from "@zama-fhe/sdk/chains";
import sale from "./sale.json";

const CUSDC: Address = "0xbD875FBC6048461f703691793049Da082CeF9e78"; // Zama's test cUSDC, 6 decimals
const USDC: Address = "0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC"; // the test dollar under it, free to mint
const local = ["localhost", "127.0.0.1"].includes(location.hostname);
const q = new URLSearchParams(location.search);
// a different RPC is only accepted on a developer's own machine: a link must not be able to swap the chain under a visitor
const RPC = (local && q.get("rpc")) || "https://bsc-testnet-rpc.publicnode.com";
const MIN = 60;
const abi = sale.abi as any;
const usdcAbi = parseAbi(["function mint(address,uint256)", "function balanceOf(address) view returns (uint256)"]);
const cAbi = parseAbi([
  "function confidentialTransferAndCall(address to, bytes32 amount, bytes proof, bytes data) returns (bytes32)",
  "function confidentialBalanceOf(address) view returns (bytes32)",
]);
const pc = createPublicClient({ chain: bscTestnet, transport: http(RPC) });
const money = (v: bigint) => Number(formatUnits(v, 6)).toLocaleString("en-US", { maximumFractionDigits: 2 });
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const LOCK = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="4" y="10.5" width="16" height="10" rx="2.5"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/></svg>`;
const sealed = `<span class="seal">${LOCK}Sealed</span>`;

type Eth = { request(a: { method: string; params?: unknown }): Promise<any>; on?(e: string, f: () => void): void };
let eth: Eth | undefined, me: Address | undefined, sdk: ZamaSDK | undefined;
let wallet: ReturnType<typeof createWalletClient> | undefined;
let busy = false;

// EIP-6963: wallets announce themselves; the first one is used, else window.ethereum
window.addEventListener("eip6963:announceProvider", (e: any) => { eth ??= e.detail?.provider; });
window.dispatchEvent(new Event("eip6963:requestProvider"));

async function connect() {
  eth = eth ?? (window as any).ethereum;
  if (!eth) throw new Error("No wallet found. Open this page in a browser with an EVM wallet, such as MetaMask or Binance Wallet.");
  const [a] = await eth.request({ method: "eth_requestAccounts" });
  if (Number(await eth.request({ method: "eth_chainId" })) !== 97) {
    try { await eth.request({ method: "wallet_switchEthereumChain", params: [{ chainId: "0x61" }] }); }
    catch (e: any) {
      if (e?.code !== 4902) throw e;
      await eth.request({ method: "wallet_addEthereumChain", params: [{ chainId: "0x61", chainName: "BNB Smart Chain Testnet", nativeCurrency: { name: "tBNB", symbol: "tBNB", decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: ["https://testnet.bscscan.com"] }] });
    }
  }
  me = getAddress(a);
  wallet = createWalletClient({ account: me, chain: bscTestnet, transport: custom(eth as any) });
  sdk?.dispose();
  sdk = new ZamaSDK(createConfig({ chains: [{ ...fhe, network: RPC }], publicClient: pc as any, walletClient: wallet as any, relayers: { [fhe.id]: web() } }));
  $("wallet").textContent = `${me.slice(0, 6)}…${me.slice(-4)}`;
  eth.on?.("accountsChanged", () => location.reload());
  eth.on?.("chainChanged", () => location.reload());
}
const need = async () => { if (!me) await connect(); };
const say = (t: string, kind = "") => { const s = $("status"); if (s) { s.textContent = t; s.className = kind; } };

/** One action at a time: button off, plain-language progress, plain-language errors. */
async function act(f: () => Promise<string>) {
  if (busy) return;
  busy = true; document.querySelectorAll<HTMLButtonElement>("main button").forEach((b) => (b.disabled = true));
  let end: [string, string];
  try { await need(); end = [await f(), "good"]; }
  catch (e: any) {
    const m = String(e?.shortMessage ?? e?.message ?? e);
    console.error(e);
    end = [/reject|denied/i.test(m) ? "Cancelled in your wallet. Nothing was sent." : /insufficient funds/i.test(m) ? "This wallet needs a little test BNB for network fees." : m.split("\n")[0], "bad"];
  }
  busy = false;
  document.querySelectorAll<HTMLButtonElement>("main button").forEach((b) => (b.disabled = false));
  if (addr) await refresh().catch(console.error);
  say(...end);
}
async function mined(hash: Hex) {
  const r = await pc.waitForTransactionReceipt({ hash });
  if (r.status !== "success") throw new Error("The transaction failed on chain. Nothing changed.");
  return r;
}
/** Simulates first, so a refusal is shown before the wallet asks for a signature. */
async function send(address: Address, a: any, functionName: string, args: unknown[]) {
  const { request } = await pc.simulateContract({ account: me!, address, abi: a, functionName, args } as any);
  return mined(await wallet!.writeContract(request as any));
}
const read = (functionName: string, args: unknown[] = []) => pc.readContract({ address: addr!, abi, functionName, args }) as Promise<any>;

const param = q.get("sale");
const addr = param && isAddress(param) ? getAddress(param) : undefined;

const how = `<section class="howto">
<div><h2>Nobody sees demand</h2><p>Each payment is encrypted in your browser, and the running total stays encrypted on chain. There is nothing to snipe or copy.</p></div>
<div><h2>One price for everyone</h2><p>When the sale ends, only the total is opened. Everyone pays that total divided by the supply, whenever they came in.</p></div>
<div><h2>A way out, always</h2><p>If the goal is missed, everyone gets their money back. If the total can't be opened within 3 days, the same. There is no owner who can stop it.</p></div>
</section>`;

function home() {
  $("main").innerHTML = `<h1>A token sale nobody can snipe</h1>
<p class="lead">Buyers pay with encrypted dollars. No one, not even you, can see how much is in until the sale is over.</p>
<div class="cols">
<form id="make">
<label>Token name<input name="name" required maxlength="32" value="Sealed Banana" /></label>
<label>Symbol<input name="symbol" required maxlength="10" pattern="[A-Za-z0-9]+" value="SBANANA" /></label>
<label>Runs for, minutes<input name="mins" type="number" min="5" max="43200" required value="60" /></label>
<label>Goal, test dollars<input name="goal" type="number" min="1" max="1000000" required value="10" /></label>
<label>Most per wallet, test dollars<input name="cap" type="number" min="1" max="1000000" required value="500" /></label>
<label>Fewest buyers<input name="buyers" type="number" min="2" max="1000" required value="2" /></label>
<button class="gold">Create the sale</button>
<p id="status" role="status" style="grid-column:1/-1"></p>
</form>
<div class="panel stack"><h2>Open a sale</h2><div class="row"><input id="open" placeholder="Sale address, 0x…" aria-label="Sale address" /><button class="ghost" id="go">Open</button></div>
<p class="note">1 billion tokens are made: 800 million for buyers, 200 million for the creator, and only if the goal is met.</p></div>
</div>${how}`;
  $("go").onclick = () => { const v = ($("open") as HTMLInputElement).value.trim(); isAddress(v) ? (location.search = `?sale=${v}${keep()}`) : say("That isn't a sale address.", "bad"); };
  $("make").onsubmit = (ev) => {
    ev.preventDefault();
    const f = new FormData(ev.target as HTMLFormElement), n = (k: string) => Number(f.get(k));
    void act(async () => {
      say("Confirm in your wallet to create the sale…");
      const now = Number((await pc.getBlock()).timestamp);
      const hash = await wallet!.deployContract({ account: me!, chain: bscTestnet, abi, bytecode: sale.bytecode as Hex, args: [
        String(f.get("name")).trim(), String(f.get("symbol")).trim().toUpperCase(), "",
        { payToken: CUSDC, creator: me, saleSupply: parseUnits("800000000", 6), creatorSupply: parseUnits("200000000", 6), softCap: parseUnits(String(n("goal")), 6), walletCap: parseUnits(String(n("cap")), 6), minBuyers: n("buyers"), endsAt: now + n("mins") * MIN },
      ] } as any);
      say("Creating the sale…");
      const r = await mined(hash);
      location.search = `?sale=${r.contractAddress}${keep()}`;
      return "Created. Opening it…";
    });
  };
}
const keep = () => (local && q.get("rpc") ? `&rpc=${encodeURIComponent(q.get("rpc")!)}` : "");

let t: any, endsAt = 0, skew = 0, mine: string | undefined, tokens: string | undefined;
async function refresh() {
  const [terms, phase, buyers, total, joined, claimed, withdrawn, block] = await Promise.all([
    read("terms"), read("phase"), read("buyers"), read("totalRaised"),
    me ? read("joined", [me]) : false, me ? read("claimed", [me]) : false, read("raiseWithdrawn"), pc.getBlock(),
  ]);
  const [, creator, saleSupply, , softCap, walletCap, minBuyers, ends] = terms;
  t = { creator, saleSupply, softCap, walletCap, minBuyers, phase: Number(phase), buyers: Number(buyers), total, joined, claimed, withdrawn };
  endsAt = Number(ends); skew = Number(block.timestamp) - Date.now() / 1000;
  draw();
}
const left = () => Math.max(0, Math.floor(endsAt - (Date.now() / 1000 + skew)));
const clock = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}d ` : "") + [Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60, s % 60].map((x) => String(x).padStart(2, "0")).join(":");
const stage = () => (t.phase === 0 ? (left() ? "open" : "ended") : ["", "closing", "won", "lost"][t.phase]);

function draw() {
  const s = stage(), done = s === "won" || s === "lost";
  $("head").textContent = { open: clock(left()), ended: "Sale over", closing: "Opening the total", won: "Goal met", lost: "Refunds are open" }[s]!;
  $("sub").textContent = {
    open: "left. The total stays sealed until then.", ended: "Anyone can now ask for the total to be opened.", closing: "Zama's key network has to sign the total. Then anyone can post it.",
    won: `${money(t.total)} test dollars raised. Everyone paid the same price.`, lost: t.total ? `It raised ${money(t.total)}, under the goal of ${money(t.softCap)}.` : "The total was never opened. Everyone can take their money back.",
  }[s]!;
  $("total").innerHTML = done && t.total ? `${money(t.total)}` : sealed;
  $("buyers").textContent = `${t.buyers} (at least ${t.minBuyers} needed)`;
  $("goal").textContent = money(t.softCap);
  $("cap").textContent = money(t.walletCap);
  $("mine").innerHTML = !me ? "Connect a wallet" : !t.joined ? "Nothing yet" : mine ? `${esc(mine)}, only you can see this` : sealed;
  const show = (id: string, on: boolean) => ($(id).hidden = !on);
  show("buy", s === "open"); show("reveal", Boolean(me && t.joined && !mine));
  show("close", s === "ended"); show("settle", s === "closing");
  show("claim", done && Boolean(me && t.joined && !t.claimed)); $("claim").textContent = s === "lost" ? "Take my money back" : "Get my tokens";
  show("raise", s === "won" && !t.withdrawn);
  show("tokensRow", s === "won" && Boolean(me && t.claimed)); $("tokens").innerHTML = tokens ? esc(tokens) : sealed; show("seeTokens", s === "won" && Boolean(me && t.claimed && !tokens));
}

async function openValue(handle: Hex, contractAddress: Address): Promise<bigint> {
  if (/^0x0+$/.test(handle)) return 0n;
  say("Sign in your wallet to open it for yourself. This is free…");
  const r: any = await sdk!.decryption.decryptValues([{ encryptedValue: handle, contractAddress }] as any);
  return BigInt(r[handle] ?? Object.values(r)[0]);
}

async function salePage() {
  let name: string, symbol: string;
  try { [name, symbol] = await Promise.all([read("name"), read("symbol")]); await read("terms"); }
  catch { $("main").innerHTML = `<h1>No sale here</h1><p class="lead">There is no sealed sale at this address on BNB testnet. <a href="./">Start one</a>.</p>`; return; }
  document.title = `${name} sealed launch`;
  $("main").innerHTML = `<h1>${esc(name)} <span style="color:var(--muted)">${esc(symbol)}</span></h1>
<div class="cols"><section class="stack">
<div><div class="big" id="head"></div><p class="sub" id="sub"></p></div>
<div id="buy" class="stack"><div class="row"><input id="amount" type="number" inputmode="decimal" min="0" step="any" value="20" aria-label="Amount in test dollars" /><button class="gold" id="join">Pay sealed</button></div>
<p class="note">Amount in encrypted test dollars. No test dollars yet? <a href="#" id="faucet">Get 100 for free</a>.</p></div>
<button id="close" class="gold" hidden>Open the total</button><button id="settle" class="gold" hidden>Post the total</button>
<button id="claim" class="gold" hidden></button><button id="raise" class="ghost" hidden>Pay the raise to the creator</button>
<p id="status" role="status"></p></section>
<section class="panel"><h2>What the chain shows</h2><dl>
<div><dt>Paid in so far</dt><dd id="total"></dd></div><div><dt>Buyers</dt><dd id="buyers"></dd></div><div><dt>Goal</dt><dd id="goal"></dd></div><div><dt>Most per wallet</dt><dd id="cap"></dd></div>
<div><dt>You paid</dt><dd id="mine"></dd></div><div id="tokensRow" hidden><dt>Your tokens</dt><dd id="tokens"></dd></div>
<div><dt>Contract</dt><dd><a href="https://testnet.bscscan.com/address/${addr}" target="_blank" rel="noreferrer">${addr!.slice(0, 8)}…${addr!.slice(-6)}</a></dd></div></dl>
<button id="reveal" class="ghost wide" hidden>See what I paid</button><button id="seeTokens" class="ghost wide" hidden>See my tokens</button>
<p class="note" style="margin-top:14px">Your address and when you joined are public. The amount is not. A payment over the wallet limit is returned in full, and only you can tell.</p></section></div>${how}`;
  await refresh();
  setInterval(() => { if (t.phase === 0 && !busy) { const was = $("head").textContent; draw(); if (!left() && was !== "Sale over") void refresh(); } }, 1000);
  setInterval(() => { if (!busy && document.visibilityState === "visible") refresh().catch(() => {}); }, 15000);

  $("faucet").onclick = (e) => { e.preventDefault(); void act(async () => {
    const amount = parseUnits("100", 6);
    say("1 of 2: making 100 test dollars…"); await send(USDC, usdcAbi, "mint", [me!, amount]);
    say("2 of 2: encrypting them. Your wallet may ask twice…"); await sdk!.createWrappedToken(CUSDC).shield(amount);
    return "You have 100 encrypted test dollars.";
  }); };
  $("join").onclick = () => act(async () => {
    const v = ($("amount") as HTMLInputElement).value;
    if (!(Number(v) > 0)) throw new Error("Type an amount above zero.");
    const amount = parseUnits(v, 6);
    if (amount > t.walletCap) throw new Error(`The most one wallet can pay is ${money(t.walletCap)}.`);
    const bal = await pc.readContract({ address: CUSDC, abi: cAbi, functionName: "confidentialBalanceOf", args: [me!] });
    if (/^0x0+$/.test(bal)) throw new Error("This wallet has no encrypted test dollars yet. Get 100 for free first.");
    say("Encrypting your amount in this browser. The first time takes a while…");
    const enc: any = await sdk!.encrypt({ values: [{ value: amount, type: "euint64" }], contractAddress: CUSDC, userAddress: me! } as any);
    say("Confirm in your wallet…");
    await send(CUSDC, cAbi, "confidentialTransferAndCall", [addr!, enc.encryptedValues[0], enc.inputProof, "0x"]);
    mine = undefined;
    // ERC-7984 moves zero instead of failing when a balance is too low, so the only honest check is to open your own amount
    return "Sent, with the amount sealed. Press See what I paid to check it was accepted.";
  });
  $("reveal").onclick = () => act(async () => { mine = money(await openValue(await read("paidBy", [me!]), addr!)); return Number(mine.replace(/,/g, "")) ? "Opened for you only." : "Nothing was accepted: your balance was too low, or it went over the wallet limit."; });
  $("seeTokens").onclick = () => act(async () => { tokens = `${money(await openValue(await read("confidentialBalanceOf", [me!]), addr!))} ${symbol}`; return "Opened for you only."; });
  $("close").onclick = () => act(async () => { say("Confirm in your wallet…"); await send(addr!, abi, "close", []); return "Asked for the total to be opened."; });
  $("settle").onclick = () => act(async () => {
    say("Getting the signed total…");
    const h: Hex = await read("sealedTotal"), r: any = await sdk!.decryption.decryptPublicValues([h] as any);
    const total = BigInt(r.clearValues[h] ?? Object.values(r.clearValues)[0]);
    if (encodeAbiParameters([{ type: "uint256" }], [total]) !== r.abiEncodedClearValues) throw new Error("The signed total came back in a form this page doesn't know. Nothing was sent.");
    say("Confirm in your wallet…"); await send(addr!, abi, "settle", [total, r.decryptionProof]);
    return "The total is on chain.";
  });
  $("claim").onclick = () => act(async () => { say("Confirm in your wallet…"); await send(addr!, abi, "claim", [me!]); return t.phase === 3 ? "Your money is back, still encrypted." : "Your tokens are in your wallet, encrypted."; });
  $("raise").onclick = () => act(async () => { say("Confirm in your wallet…"); await send(addr!, abi, "withdrawRaise", []); return "Paid to the creator."; });
}

$("wallet").onclick = () => connect().then(() => (addr ? refresh() : undefined)).catch((e) => say(String(e?.message ?? e).split("\n")[0], "bad"));
addr ? void salePage() : home();
