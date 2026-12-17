import { writeFileSync } from "node:fs";

import { ChamberClient } from "../src/chamber.ts";
import { readSerial } from "../src/identify.ts";

const FRAME_DEADLINE_MS = 30000;

const [host, accessCode, count = "3"] = process.argv.slice(2);
const wanted = Number(count);
if (!host || !accessCode || !Number.isInteger(wanted) || wanted < 1) {
  console.error("usage: node tools/chamber-probe.mts <host> <access code> [frames]");
  process.exit(2);
}
const serial = await readSerial(host, true).catch((e: unknown) => {
  console.error("chamber-probe:", e instanceof Error ? e.message : e);
  process.exit(1);
});
const client = new ChamberClient(host, accessCode, serial, true, console);
const firstFramePath = "/tmp/chamber-probe.jpg";
const started = Date.now();
let n = 0;
// the client retries for as long as it is wanted
const deadline = setTimeout(() => {
  client.stop();
  console.error(`chamber-probe: no frame within ${FRAME_DEADLINE_MS / 1000}s`);
  process.exitCode = 1;
}, FRAME_DEADLINE_MS);
client.on("frame", (frame) => {
  // stop() does not hold back the frames left in the chunk being parsed
  if (n >= wanted) return;
  n++;
  deadline.refresh();
  console.log(
    `frame ${n}: ${frame.length} bytes at +${((Date.now() - started) / 1000).toFixed(2)}s`
  );
  if (n === 1) writeFileSync(firstFramePath, frame);
  if (n === wanted) {
    clearTimeout(deadline);
    client.stop();
    console.log("first frame:", firstFramePath);
  }
});
client.start();
