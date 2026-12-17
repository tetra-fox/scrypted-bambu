import { identifyPrinter } from "../src/identify.ts";
import { SKIP_CERTIFICATE_CHECK, toolArguments } from "./args.mts";

const { positionals, verify } = toolArguments();
const [host, accessCode] = positionals;
if (!host || !accessCode) {
  console.error(`usage: node tools/identify.mts [${SKIP_CERTIFICATE_CHECK}] <host> <access code>`);
  process.exit(2);
}
try {
  console.log(JSON.stringify(await identifyPrinter(host, accessCode, verify), null, 2));
} catch (e) {
  console.error("identify:", e instanceof Error ? e.message : e);
  process.exitCode = 1;
}
