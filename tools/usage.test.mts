import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const run = (tool: string, ...args: string[]) =>
  spawnSync(process.execPath, [join(import.meta.dirname, tool), ...args], { encoding: "utf8" });

for (const [tool, usage, bad] of [
  ["chamber-probe.mts", "<host> <access code> [frames]", ["abc", "0", "1.5", "-2"]],
  ["stream-check.mts", "<host> <access code> [seconds]", ["abc", "0", "-2", "Infinity"]]
] as const) {
  for (const value of bad) {
    test(`${tool} rejects ${value} as its optional argument`, () => {
      const { status, stderr } = run(tool, "127.0.0.1", "code", value);
      assert.equal(status, 2);
      assert.equal(stderr.trim(), `usage: node tools/${tool} ${usage}`);
    });
  }
}
