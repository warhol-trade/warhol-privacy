// After `forge build`: copies the sale's ABI and bytecode into the page.
import { readFileSync, writeFileSync } from "node:fs";
const a = JSON.parse(readFileSync(new URL("../out/SealedLaunch.sol/SealedLaunch.json", import.meta.url)));
writeFileSync(new URL("./src/sale.json", import.meta.url), JSON.stringify({ abi: a.abi, bytecode: a.bytecode.object }));
