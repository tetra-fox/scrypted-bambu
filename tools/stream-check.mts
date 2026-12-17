import { spawn } from "node:child_process";

import { ChamberClient } from "../src/chamber.ts";
import { FrameFeed } from "../src/feed.ts";
import { readSerial } from "../src/identify.ts";
import {
  chamberInputArguments,
  DEFAULT_ENCODER_ARGUMENTS,
  FRAME_PACING_MS,
  splitArguments,
  STALE_FRAME_MS
} from "../src/pipeline.ts";
import { SKIP_CERTIFICATE_CHECK, toolArguments } from "./args.mts";

const { positionals, verify } = toolArguments();
const [host, accessCode, seconds = "12"] = positionals;
const durationMs = Number(seconds) * 1000;
if (!host || !accessCode || !Number.isFinite(durationMs) || durationMs <= 0) {
  console.error(
    `usage: node tools/stream-check.mts [${SKIP_CERTIFICATE_CHECK}] <host> <access code> [seconds]`
  );
  process.exit(2);
}

const serial = await readSerial(host, verify).catch((e: unknown) => {
  console.error("stream-check:", e instanceof Error ? e.message : e);
  process.exit(1);
});
const feed = new FrameFeed(
  (count) => console.log(`feed clients: ${count}`),
  FRAME_PACING_MS,
  STALE_FRAME_MS
);
const client = new ChamberClient(host, accessCode, serial, verify, console);
client.on("frame", (frame) => feed.push(frame));
client.start();

const url = `http://127.0.0.1:${await feed.listen()}/`;
const args = [
  // rebroadcast's default input prefix
  "-hide_banner",
  "-loglevel",
  "warning",
  "-nostats",
  "-fflags",
  "+genpts",
  ...chamberInputArguments(url),
  ...splitArguments(DEFAULT_ENCODER_ARGUMENTS),
  "-progress",
  "pipe:1",
  "-f",
  "null",
  "/dev/null"
];
console.log("command: ffmpeg", args.join(" "));
const ffmpeg = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "inherit"] });

const progress: Record<string, string> = {};
ffmpeg.stdout.on("data", (chunk: Buffer) => {
  for (const line of chunk.toString().split("\n")) {
    const [key, value] = line.split("=");
    if (key && value !== undefined) progress[key.trim()] = value.trim();
  }
});

const started = Date.now();
const deadline = setTimeout(() => ffmpeg.kill("SIGINT"), durationMs);
// close follows a failed spawn too
ffmpeg.on("error", (e) => console.error("stream-check: ffmpeg:", e.message));
// progress is flushed on exit
ffmpeg.on("close", () => {
  clearTimeout(deadline);
  const frames = Number(progress.frame ?? 0);
  console.log(
    `encoded: ${frames} frames, out_time ${progress.out_time ?? "N/A"} in ${((Date.now() - started) / 1000).toFixed(1)}s`
  );
  // ffmpeg exits 255 after the SIGINT, so the frame count tells a working pipeline apart
  if (frames === 0) {
    console.error("stream-check: ffmpeg encoded no frames");
    process.exitCode = 1;
  }
  client.stop();
  feed.close();
});
