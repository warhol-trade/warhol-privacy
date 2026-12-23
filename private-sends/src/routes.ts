/**
 * The private routes, and for each one exactly what stays visible and to whom. This text goes on cards and into chats,
 * so it says what the route really does, including its weak spots.
 */
export type Rail = "railgun" | "hinkal" | "zcash" | "anoma";
export type RouteInfo = { rail: Rail; name: string; paysTo: string; sender: string; recipient: string; amount: string; trust: string; speed: string; fee: string };

export function routeInfo(rail: Rail, confidential = false): RouteInfo {
  if (rail === "railgun") return {
    rail, name: "Railgun", paysTo: "a private 0zk address",
    sender: "Visible: this wallet is seen putting money into Railgun", recipient: "Hidden from everyone but the owner", amount: "The deposit is visible; later moves inside Railgun are not",
    trust: "Smart contracts and zero-knowledge proofs only", speed: "Seconds to send; the owner can move it after about an hour", fee: "0.25%",
  };
  if (rail === "hinkal") return {
    rail, name: "Hinkal", paysTo: "any normal 0x address on BNB Chain",
    sender: "Visible: this wallet is seen paying into Hinkal's pool", recipient: "Sees money from Hinkal's pool, not this wallet", amount: "Both sides are visible, so a rare amount or a quick payout can be matched up",
    trust: "Hinkal's server (in a hardware enclave) knows both sides and makes the payout", speed: "Under a minute, or spread over a time you pick", fee: "0.1% plus about $0.02",
  };
  if (rail === "anoma") return {
    rail, name: "AnomaPay", paysTo: "a private AnomaPay address",
    sender: "Visible: this wallet is seen putting money into AnomaPay", recipient: "Not shown on chain; the owner sees it in their AnomaPay account", amount: "The deposit is visible; later moves inside AnomaPay are not",
    trust: "AnomaPay's server makes the proof, so it knows both sides. It can't move the money", speed: "A minute or two", fee: "None right now, and AnomaPay pays the network fee of the deposit",
  };
  return {
    rail, name: "Zcash", paysTo: "a Zcash address (u1… is shielded, t1… is public)",
    sender: "Visible: this wallet is seen paying NEAR Intents", recipient: confidential ? "Kept off NEAR's public ledger, and hidden on Zcash for a u1 address" : "Hidden on Zcash for a u1 address, but NEAR's public ledger lists the address paid",
    amount: confidential ? "The deposit is visible; the swap is not on the public ledger" : "Visible on NEAR's public ledger",
    trust: "NEAR Intents makes the swap and pays the ZEC", speed: "About 2 to 5 minutes", fee: "Inside the ZEC amount shown",
  };
}

/** Which route an address calls for. Null when it isn't an address any private route can pay. */
export function railFor(to: string): Rail | null {
  const s = to.trim();
  if (/^0zk1/.test(s)) return "railgun";
  if (/^0x[0-9a-fA-F]{40}$/.test(s)) return "hinkal";
  if (/^(u1|t1|t3|tex1|zs1)/.test(s)) return "zcash";
  // three keys and a checksum in base58: far longer than a Solana address
  if (/^[1-9A-HJ-NP-Za-km-z]{170,190}$/.test(s)) return "anoma";
  return null;
}

/** How easily an amount can be matched between deposit and payout: a round amount hides among others, a rare one doesn't. */
export function amountStandsOut(amount: number): boolean {
  const digits = amount.toPrecision(12).replace(/^0\.0*/, "").replace(".", "").replace(/0+$/, "");
  return digits.length > 2;
}
