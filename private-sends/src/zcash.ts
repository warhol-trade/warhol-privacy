/** Zcash mainnet addresses: checksums verified, and whether the address is shielded (hides who is paid on Zcash's ledger). */
import { bech32m, createBase58check } from "@scure/base";
import { createHash } from "node:crypto";

export type ZcashAddress = { address: string; kind: "unified" | "transparent" | "exchange-only"; shielded: boolean };
const b58 = createBase58check((b: Uint8Array) => new Uint8Array(createHash("sha256").update(b).digest()));

export const looksZcash = (s: string) => /^(u1|t1|t3|tex1|zs1)/.test(s.trim());

export function decodeZcash(raw: string): ZcashAddress {
  const s = raw.trim();
  const bad = () => new Error("That Zcash address doesn't check out: a letter is wrong or missing. Copy it again from the Zcash wallet.");
  if (/^zs1/.test(s)) throw new Error("That is an older Sapling address (zs1…), which this route can't pay. Ask for the wallet's unified address, which starts with u1.");
  if (/^(u1|tex1)/.test(s)) {
    let d: { prefix: string; words: number[] };
    try { d = bech32m.decode(s as `${string}1${string}`, 1000); } catch { throw bad(); }
    const n = bech32m.fromWords(d.words).length;
    if (d.prefix === "tex" && n === 20) return { address: s, kind: "exchange-only", shielded: false };
    // ZIP 316: a unified address always holds at least one shielded receiver (32 or 43 bytes, 2 header bytes, 16 padding)
    if (d.prefix === "u" && n >= 61) return { address: s, kind: "unified", shielded: true };
    throw bad();
  }
  if (/^t[13]/.test(s)) {
    let b: Uint8Array;
    try { b = b58.decode(s); } catch { throw bad(); }
    if (b.length === 22 && b[0] === 0x1c && (b[1] === 0xb8 || b[1] === 0xbd)) return { address: s, kind: "transparent", shielded: false };
  }
  throw bad();
}
