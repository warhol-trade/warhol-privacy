# Privacy Pools v2 on BNB Chain

Put BNB into 0xbow's Privacy Pools from the command line, with the published SDK (`@0xbow/privacy-pools-v2-sdk` 1.1.0). The
proof is made on your machine. Your deposit is public. A later private withdrawal isn't tied to it on chain, though an unusual
amount, or paying out soon after depositing, makes guessing easier.

```
npm install
PRIVATE_KEY=0x… npm run pool -- status
PRIVATE_KEY=0x… npm run pool -- register             # once per wallet, two transactions
PRIVATE_KEY=0x… npm run pool -- deposit 0.02 --yes   # the pool's minimum
PRIVATE_KEY=0x… npm run pool -- withdraw 0.01 0xNew… --yes   # pay anyone, once 0xbow has approved the deposit
PRIVATE_KEY=0x… npm run pool -- exit <commitment> --yes      # take a deposit back, in public, no approval needed
```

Without `--yes` nothing is sent. `npm test` runs all of it on a local fork of BNB Chain (`anvil --fork-url …`).

## How the money is kept safe

- Pool keys come from one wallet signature, so the same wallet can always make them again.
- The note is your claim on the money. It is written to an encrypted file before anything is sent.
- The proving files are checked against the hashes pinned in the SDK.

## Core operations used

Keystore registration, deposit, private withdrawal through 0xbow's relayer, and exit (`ragequit`). `npm test` checks each against
0xbow's real contracts on a fork: 24 checks. For the withdrawal, the test adds its own deposit to the fork's approved list, and
submits the proof itself; the relayer's price is live, but nothing is sent to the relayer. No real money has gone through yet.

0xbow has to approve a deposit before it can be withdrawn privately, which can take up to 7 days. Exit works at any time.

## No archive node needed

A withdrawal or exit proof needs every wallet ever registered, and free BNB Chain nodes don't keep logs that old. `keystore.ts`
rebuilds the list from free sources: it reads the tree's root at past blocks, narrows each change down to a small window, and
reads the logs of those windows only. The list is used only if its root matches the one on chain. `keystore-snapshot.json` is a
head start, checked the same way. Set `ARCHIVE_RPC` to use your own archive node.

## Notes for 0xbow

- SDK 1.1.0 refuses its own `DEFAULT_CIRCUIT_MANIFEST`: the hashes have no `0x`, and validation wants one.
- Notes stay in memory after a deposit even with `persistentStorage` set to a file, so a restart loses them.
- `DEPLOYMENTS` has no BNB Chain entry.

MIT. The SDK's dependencies `snarkjs` and `circomlibjs` are GPL-3.0.
