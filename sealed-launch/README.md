# Sealed launch

On a normal launch everyone watches the money come in. Bots copy big buyers, and early buyers dump on late ones. Here every
amount, and the running total, is encrypted until the sale ends. Then only the total opens, and everyone pays the same price.

- `SealedLaunch.sol`: a stand-alone sale paid in confidential dollars. Demo: https://sealed.warhol.trade (BNB testnet)
- `SealedPoolLauncher.sol`: the same idea as a [Flap](https://flap.sh) Pool Launch. The pool, in confidential BNB, launches
  the token on Flap in one step, and buyers split half of the supply.
- `ConfidentialToken.sol`: confidential BNB, and the encrypted form of a launched token.

Encryption is Zama's FHEVM. Tokens follow ERC-7984 from OpenZeppelin's confidential contracts.

## How a pool launch runs

1. Someone starts a round through Flap's portal, with a soft cap, a cap per wallet, a minimum number of buyers and an end.
2. Buyers turn BNB into cBNB, then pay encrypted amounts into the round.
3. After the end, anyone calls `close()`. This asks Zama's key network to open one number, the total.
4. Anyone calls `settle()` with the signed total. At or above the soft cap the round is funded; below it, it fails.
5. Anyone calls `launch()`. All the BNB and half of the supply go into the pool on Flap.
6. `claim()` pays each buyer in the encrypted form of the token. Failed rounds refund in cBNB, encrypted too.

## What is private

| | Public | Private |
|---|---|---|
| During | Who joined and when, how many | Every amount, the total |
| After | The total, the price | What each buyer paid and got |

## Threat model

| Risk | What happens |
|---|---|
| Watching demand to snipe or copy | Nothing to watch: the contract itself can't read the amounts |
| The creator peeks or runs | No owner and no upgrades. The creator can't read amounts or touch the money |
| One buyer, so total = their amount | Below `minBuyers` (at least 2) the total is never opened |
| All buyers but one work together | They can subtract their own amounts and find the last one. A higher `minBuyers` makes this harder |
| Turning in exactly what you pay | Wrapping is public. Wrap more than you pay in, or earlier |
| Someone sends a false total | Refused: it needs the key network's signatures |
| Flap refuses the launch | After 3 days anyone can call `expire()` and everyone is refunded |
| The key network stops answering | A pool round can't settle until it answers again. The stand-alone sale refunds after 3 days |
| Zama's network is broken or colludes | Amounts could be read. This is the trust we rest on |
| One person, many wallets | Not prevented. The cap is per wallet |

**Misuse.** Sealed amounts could hide that a creator bought their own sale. The number of buyers and their addresses stay
public so that people can judge.

## Run it

Needs Foundry 1.3 and Node 22.

```
forge soldeer install
forge test            # 22 tests on a local stack
FORK=1 forge test --match-contract Fork     # 14 more on Flap's and Zama's real contracts (testnet and mainnet forks)
forge script script/DeployPool.s.sol --rpc-url https://bsc-testnet-rpc.publicnode.com --account <name> --broadcast
cd web && npm install && npm run dev
```

## Limits and next step

Not audited: the deploy scripts only run on BNB testnet. Flap must open the factory before a round can start. OpenFour's
modules need Four.meme's review, so the launcher runs on Flap first. Next: a testnet round with real buyers, then an OpenFour
version.

MIT. `src/flap/` holds Flap's own interface files (MIT), copied from their example repository.
