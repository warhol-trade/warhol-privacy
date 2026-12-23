// Drives the built page in headless Chrome against a local copy of BNB testnet (pretend money):
//   anvil --fork-url https://bsc-testnet-rpc.publicnode.com --port 8597 --chain-id 97
//   node browser-test.mjs "$PWD/dist" /tmp      (screenshots go to the second folder)
import { spawn } from "node:child_process"; import { createServer } from "node:http"; import { readFileSync, existsSync, writeFileSync, mkdtempSync } from "node:fs"; import { extname, join } from "node:path"; import { tmpdir } from "node:os";
const D = process.argv[2], OUT = process.argv[3], RPC = "http://127.0.0.1:8597";
const mime = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".wasm": "application/wasm", ".json": "application/json" };
createServer((q, r) => { let p = join(D, decodeURIComponent(q.url.split("?")[0])); if (p.endsWith("/")) p += "index.html"; if (!existsSync(p)) { r.writeHead(404); return r.end(); } r.writeHead(200, { "content-type": mime[extname(p)] ?? "application/octet-stream" }); r.end(readFileSync(p)); }).listen(4599, "127.0.0.1");
const rpc = async (method, params = []) => { const j = await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(j.error.message); return j.result; };
const accts = await rpc("eth_accounts"); for (const a of accts.slice(0, 2)) { await rpc("anvil_setBalance", [a, "0x8ac7230489e80000"]); await rpc("anvil_setCode", [a, "0x"]); }
const chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", ["--headless=new", "--remote-debugging-port=9377", `--user-data-dir=${mkdtempSync(join(tmpdir(), "sl-"))}`, "--no-first-run", "--window-size=1200,900", "about:blank"], { stdio: "ignore" });
const bye = (c) => { chrome.kill(); process.exit(c); }; setTimeout(() => { console.log("TIME LIMIT"); bye(2); }, 100000);
let ws; for (let i = 0; i < 40; i++) { try { const l = await (await fetch("http://127.0.0.1:9377/json")).json(); ws = l.find((x) => x.type === "page").webSocketDebuggerUrl; break; } catch { await new Promise((r) => setTimeout(r, 250)); } }
const s = new WebSocket(ws); await new Promise((r) => (s.onopen = r)); let n = 0; const w = new Map();
s.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id) w.get(d.id)?.(d.result ?? d); else if (d.method === "Runtime.consoleAPICalled" && d.params.type === "error") console.log("  console:", d.params.args.map((a) => (a.description ?? a.value ?? "")).join(" ").slice(0, 600)); else if (d.method === "Runtime.exceptionThrown") console.log("  exception:", d.params.exceptionDetails.exception?.description?.slice(0, 400)); };
const c = (method, params = {}) => new Promise((r) => { w.set(++n, r); s.send(JSON.stringify({ id: n, method, params })); });
const ev = async (e) => (await c("Runtime.evaluate", { expression: e, awaitPromise: true, returnByValue: true })).result?.value;
await c("Page.enable"); await c("Runtime.enable");
const shim = (a) => `window.ethereum={request:async({method,params})=>{if(method==="eth_requestAccounts"||method==="eth_accounts")return["${a}"];if(method==="wallet_switchEthereumChain")return null;const j=await(await fetch("${RPC}",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params:params??[]})})).json();if(j.error)throw Object.assign(new Error(j.error.message),{code:j.error.code});return j.result}}`;
let sid = (await c("Page.addScriptToEvaluateOnNewDocument", { source: shim(accts[0]) })).identifier;
const wait = async (e, ms = 45000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(e).catch(() => 0)) return true; await new Promise((r) => setTimeout(r, 200)); } return false; };
const shot = async (f, wd = 1200, h = 900) => { await c("Emulation.setDeviceMetricsOverride", { width: wd, height: h, deviceScaleFactor: 1, mobile: wd < 600 }); await new Promise((r) => setTimeout(r, 250)); const p = await c("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }); writeFileSync(join(OUT, f), Buffer.from(p.data, "base64")); };
let bad = 0; const ok = (l, v, d = "") => { console.log(v ? "PASS" : "FAIL", l, d); if (!v) bad++; };
const status = () => ev(`document.getElementById("status")?.textContent+" ["+document.getElementById("status")?.className+"]"`);
const settled = `["good","bad"].includes(document.getElementById("status")?.className)&&!document.querySelector("main button:disabled")`;
const click = async (id, l, want = /\[good\]/) => { const t = Date.now(); await ev(`(()=>{const x=document.getElementById("status");x.className="";document.getElementById("${id}").click()})()`); await wait(settled, 60000); const m = await status(); ok(l, want.test(m), `${m} ${Date.now() - t} ms`); return m; };
const base = "http://127.0.0.1:4599/", k = "rpc=" + encodeURIComponent(RPC);
await c("Page.navigate", { url: base + "?" + k }); await wait(`!!document.getElementById("make")`); await shot("home.png"); await shot("home-phone.png", 390, 1100);
ok("no sideways scroll on a phone", await ev(`document.documentElement.scrollWidth<=innerWidth`));
await ev(`document.querySelector("#make button").click()`); ok("sale created and opened", await wait(`location.search.includes("sale=0x")&&!!document.getElementById("head")?.textContent`, 40000), await status());
const sale = await ev(`new URLSearchParams(location.search).get("sale")`); console.log("  sale", sale);
await click("join", "paying with no money is explained", /no encrypted test dollars.*\[bad\]/);
await click("faucet", "got 100 encrypted test dollars");
await click("join", "paid 20, sealed");
ok("page shows one buyer and a sealed total", /^1 /.test(await ev(`document.getElementById("buyers").textContent`)) && /Sealed/.test(await ev(`document.getElementById("total").textContent`)));
await shot("sale.png"); await shot("sale-phone.png", 390, 1200);
await c("Page.removeScriptToEvaluateOnNewDocument", { identifier: sid }); await c("Page.addScriptToEvaluateOnNewDocument", { source: shim(accts[1]) });
await c("Page.reload"); await wait(`!!document.getElementById("head")?.textContent`);
await click("faucet", "second buyer got test dollars"); await click("join", "second buyer paid, sealed");
await rpc("evm_increaseTime", [3700]); await rpc("evm_mine"); await c("Page.reload"); await wait(`!!document.getElementById("head")?.textContent`); await ev(`document.getElementById("wallet").click()`); await wait(`!document.getElementById("close").hidden`);
await click("close", "anyone can ask for the total after the end");
ok("page moves on to posting the total", await ev(`!document.getElementById("settle").hidden`), await ev(`document.getElementById("head").textContent`)); await shot("closing.png");
console.log(bad ? `${bad} FAILED` : "all passed"); bye(bad ? 1 : 0);
