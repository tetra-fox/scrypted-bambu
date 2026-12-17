import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { test } from "node:test";
import tls, { type TLSSocket } from "node:tls";

import { connectPrinter } from "./tls.ts";

test("only a missing serial skips the check of who the certificate is issued to", (t) => {
  const seen: tls.ConnectionOptions[] = [];
  // no connection is made, the options are what is under test
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) => {
    seen.push(options);
    return new net.Socket() as TLSSocket;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  connectPrinter("printer", 8883, undefined, true);
  connectPrinter("printer", 8883, "", true);
  connectPrinter("printer", 8883, "SERIAL", true);
  const [anyPrinter, emptySerial, knownSerial] = seen;
  assert.equal(typeof anyPrinter.checkServerIdentity, "function");
  assert.equal(emptySerial.checkServerIdentity, undefined);
  assert.equal(emptySerial.servername, "");
  assert.equal(knownSerial.checkServerIdentity, undefined);
  assert.equal(knownSerial.servername, "SERIAL");
});
