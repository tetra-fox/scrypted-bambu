import assert from "node:assert/strict";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { type TestContext, test } from "node:test";
import tls from "node:tls";

import { connectErrorMessage, connectPrinter } from "./tls.ts";

const SERIAL = "01P00A000000000";

// throwaway ec p-256 certificates that only these tests trust. a ca, and a leaf it signed
// with the serial as its common name and no subject alt name, as a printer's has
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBmDCCAT+gAwIBAgIUbBbDhjfc4yq8W600bzUsHzNdOLYwCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWc2NyeXB0ZWQtYmFtYnUgdGVzdCBDQTAgFw0yNjEyMTcwODM3
MzBaGA8yMTI2MTEyMzA4MzczMFowITEfMB0GA1UEAwwWc2NyeXB0ZWQtYmFtYnUg
dGVzdCBDQTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABAoMDYpBSFxX3UzF5KqY
m9Kh6psiKm3CGWwbhqVzyj2WZ7t9fIP90C/j1IBB6By/eNaX0n6YO4OMkqafaTHB
pOmjUzBRMB0GA1UdDgQWBBS3fUUAkbb3LMgTndSLpruZ1SubfTAfBgNVHSMEGDAW
gBS3fUUAkbb3LMgTndSLpruZ1SubfTAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49
BAMCA0cAMEQCIDLy25dDV8Aja0MIfxWNtA2FA23+/9otb4tSvyHCcFm3AiBNZ2xW
ya2A1PfpGSb2EczUUfdGvc+D0KJu7xbEhK0sHQ==
-----END CERTIFICATE-----`;
const LEAF = `-----BEGIN CERTIFICATE-----
MIIBgjCCASegAwIBAgIUV8eJ3ISCCNgymAt6fKHJSViIBvEwCgYIKoZIzj0EAwIw
ITEfMB0GA1UEAwwWc2NyeXB0ZWQtYmFtYnUgdGVzdCBDQTAgFw0yNjEyMTcwODM3
MzBaGA8yMTI2MTEyMzA4MzczMFowGjEYMBYGA1UEAwwPMDFQMDBBMDAwMDAwMDAw
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE4N+YhW5B7+727qCt33BUooMunkKw
CyNPMLChWBq044mB84+y/gUzcgx8gKWl68xzktunu0mASxyN1iiKVUNja6NCMEAw
HQYDVR0OBBYEFLg/32QZl4fvqggSi0JjzPDI8hg2MB8GA1UdIwQYMBaAFLd9RQCR
tvcsyBOd1Iumu5nVK5t9MAoGCCqGSM49BAMCA0kAMEYCIQCxRVdkE2aLUfPr1VMR
nUh49FqnyWgel/Z/kZrXg6ThggIhAIzgxfCvvds92nEBauIQ96iSkZiRL/PUe0MX
4RyhjwOJ
-----END CERTIFICATE-----`;
const LEAF_KEY = `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIKWP7zYN1tTsJw+FeVKxXHyZu5EyzOey708rfus0XD9ooAoGCCqGSM49
AwEHoUQDQgAE4N+YhW5B7+727qCt33BUooMunkKwCyNPMLChWBq044mB84+y/gUz
cgx8gKWl68xzktunu0mASxyN1iiKVUNjaw==
-----END EC PRIVATE KEY-----`;

const CERTIFICATE_CHECK = /^the printer's certificate failed the check/;
const WRONG_PRINTER = "a different printer answered at this address, check the ip address";

const startPrinter = async (t: TestContext) => {
  const server = tls.createServer({ cert: LEAF, key: LEAF_KEY }).listen(0, "127.0.0.1");
  // the refused handshakes end as errors on this side too
  server.on("tlsClientError", () => {});
  server.on("secureConnection", (socket) => socket.on("error", () => {}));
  t.after(() => server.close());
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
};

// "accepted", or the message the plugin shows for the refusal
const handshake = (port: number, serial: string | undefined, verify: boolean) =>
  new Promise<string>((resolve) => {
    const socket = connectPrinter("127.0.0.1", port, serial, verify);
    socket.once("error", (e) => resolve(connectErrorMessage(e)));
    socket.once("secureConnect", () => {
      socket.destroy();
      resolve("accepted");
    });
  });

test("a certificate bambu did not sign is refused unless the check is skipped", async (t) => {
  const port = await startPrinter(t);
  assert.match(await handshake(port, SERIAL, true), CERTIFICATE_CHECK);
  assert.match(await handshake(port, undefined, true), CERTIFICATE_CHECK);
  assert.equal(await handshake(port, SERIAL, false), "accepted");
});

test("a signed certificate passes only for the serial it is issued to", async (t) => {
  const port = await startPrinter(t);
  const { connect } = tls;
  // the test ca stands in for bambu's wherever one is asked for, the rest is as called
  t.mock.method(tls, "connect", (options: tls.ConnectionOptions) =>
    connect(options.ca ? { ...options, ca: TEST_CA } : options)
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  assert.equal(await handshake(port, SERIAL, true), "accepted");
  assert.equal(await handshake(port, "01P00A000000001", true), WRONG_PRINTER);
  assert.equal(await handshake(port, "", true), WRONG_PRINTER);
  // the serial is still to be read off the certificate
  assert.equal(await handshake(port, undefined, true), "accepted");
});
