# Warhol Privacy

Private payments and private token launches on BNB Chain, built for the BNB Privacy Hackathon.

[Warhol](https://warhol.trade) is a wallet inside your AI chat. You say who to pay, it shows a card, and you hold to confirm.

| Folder | What it is |
|---|---|
| [`private-sends/`](private-sends) | Pay a 0x, Zcash or AnomaPay address without a direct link from your wallet. The address picks the route |
| [`sealed-launch/`](sealed-launch) | Token sales where every amount stays encrypted until the end, with Zama's FHEVM. One stand-alone, one that launches on Flap. Demo on BNB testnet: https://sealed.warhol.trade |
| [`privacy-pools/`](privacy-pools) | Privacy Pools v2 from the command line: deposit, pay privately, or take a deposit back |
| [`docs/ROUTING-REPORT.md`](docs/ROUTING-REPORT.md) | Private sends over the Nym mixnet: what went where |

## Private sends

| Address | Route | What the chain shows | Who still knows both sides |
|---|---|---|---|
| `0x…` | Hinkal | A deposit from you, a payout from the pool | Hinkal |
| `u1…` or `t1…` | NEAR Intents to Zcash, confidential mode | A deposit from you. A `u1` payout is shielded | NEAR Intents |
| AnomaPay address | AnomaPay | A deposit from you, not whose address got it | AnomaPay's server, which makes the proof |
| `0zk1…` | Railgun (not in this repository) | A deposit from you | Nobody |

No route hides everything: the deposit from your wallet is always public. The card says so before you confirm.

`src/` runs on its own. `inside-warhol/send.ts` is there to read: it needs Warhol's wallet and signer, which aren't here.

## What is tested, and what isn't

| Part | Tested | Not yet |
|---|---|---|
| Hinkal, Zcash | Live in Warhol. Cards and deposits on a BNB Chain fork, live quotes and orders | A payout with real money |
| AnomaPay | Hashes match Anoma's library on 20 cases; their live service reads the deposit | A real deposit. Off in Warhol: the service isn't available in our servers' region |
| Sealed sale | Contract tests, web page on a testnet fork | A full sale on the real testnet |
| Sealed pool launch | Whole journey on forks of BNB testnet and BNB Chain, with Flap's and Zama's real contracts | Not deployed: Flap has to open the factory first |
| Privacy Pools | Everything on a fork, checked by 0xbow's real contracts; live relayer price | Any of it with real money |
| Nym | Private sends alone, about a second per request | Warhol's full server is too slow over Nym, so it doesn't run that way |

Nothing here has been audited.

## Run the checks

```
cd private-sends && npm install && npm test      # live services, throwaway wallets, no money
cd sealed-launch && forge soldeer install && forge test
cd privacy-pools && npm install && npm test      # needs: anvil --fork-url https://bsc-rpc.publicnode.com --port 8546 --chain-id 56
```

## Built before the hackathon, and new

Before 15 December 2026: Warhol itself and its Railgun sends. Everything in this repository is new.

`sealed-launch/` and `privacy-pools/` are MIT.
