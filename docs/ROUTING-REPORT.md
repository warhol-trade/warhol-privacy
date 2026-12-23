# Routing report: Warhol private sends over Nym

Made by a script in Warhol's own code on 2026-12-22, Node 24.10.0. Warhol's real code against live services on BNB Chain mainnet, with a throwaway wallet and no money moved. Tunnel ready after 8596 ms.

Overall: **PASS**

## 1. Outbound flows

| Destination | Requests | Failed inside the tunnel | Route | Reason for clearnet |
| --- | --- | --- | --- | --- |
| validator.nymtech.net | 7 | 0 | clearnet | Nym's own directory: the tunnel needs it to exist |
| api.relay.link | 3 | 0 | mixnet |  |
| api.coingecko.com | 1 | 0 | mixnet |  |
| 1click.chaindefuser.com | 4 | 0 | mixnet |  |
| api.hinkal.io | 15 | 0 | mixnet |  |
| bsc-dataseed.bnbchain.org | 12 | 0 | mixnet |  |
| validator.nymtech.net and the entry gateway |  |  | clearnet | The tunnel itself: the client must reach the mixnet |

Not in this run, and direct when Warhol runs in full: the Postgres database (Warhol's hosted database; it speaks its own protocol, not HTTP, and already knows which server is Warhol's) and Warhol's own signer.

## 2. Source IP (https://api.ipify.org)

| Path | IP |
| --- | --- |
| Mixnet | 109.199.120.30 |
| Direct | 203.0.113.7 (real address replaced) |

Result: PASS, the addresses differ

## 3. Bypass check (`net.client.socket` diagnostics channel)

| Host | Phase | Connections |
| --- | --- | --- |
| validator.nymtech.net:443 | setup | 3 |
| nym-exit.ua02.bhsysmx.st:9001 | setup | 2 |

Result: PASS, no connection to a host other than the tunnel's own. UDP sockets opened while the app ran: 0.

Limits: the tunnel's hosts stay allowed after setup; a reused socket, system DNS and other threads don't show here.

## 4. Latency (median, ms)

Services were timed side by side, each one's flows in order.

| Flow | Service | Runs | Mixnet | Direct |
| --- | --- | --- | --- | --- |
| Read USDT balance | BNB Chain RPC | 3 | 902 | 141 |
| Read BNB balance | BNB Chain RPC | 3 | 713 | 140 |
| Gas price | BNB Chain RPC | 3 | 658 | 131 |
| Check the recipient's address | BNB Chain RPC | 3 | 631 | 140 |
| Find a token | Relay | 3 | 721 | 599 |
| BNB price | CoinGecko | 1 | 11963 | cached, not timed |
| Hinkal: open a read session | Hinkal | 3 | 958 | 366 |
| Hinkal: fee quote | Hinkal | 3 | 994 | 663 |
| Hinkal: order session | Hinkal | 3 | 915 | 374 |
| Hinkal: private send order, checked | Hinkal | 3 | 1449 | 790 |
| Hinkal: payout status | Hinkal | 3 | 1117 | 383 |
| NEAR Intents: token list | NEAR Intents | 1 | 19003 | cached, not timed |
| NEAR Intents: USDT to ZEC quote | NEAR Intents | 3 | 1351 | 552 |

