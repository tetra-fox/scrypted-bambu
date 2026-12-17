// first, the sdk reads the globals this sets when printer.ts imports it
import "./sdk-stub.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, mock, test } from "node:test";
import { setImmediate as settled } from "node:timers/promises";

import { ChamberClient } from "./chamber.ts";
import { FrameFeed } from "./feed.ts";
import BambuProvider from "./main.ts";
import { MqttClient } from "./mqtt.ts";
import { BambuPrinter } from "./printer.ts";
import { deviceManager, discovered, logged, state, storage } from "./sdk-stub.ts";

const SERIAL = "01P00A000000000";

class FakeMqtt extends EventEmitter {
  subscribe() {}
  publish() {}
  end() {}

  answerIdentify() {
    for (const message of [
      { info: { command: "get_version", module: [{ product_name: "Bambu Lab P1S" }] } },
      { print: { nozzle_diameter: "0.4" } }
    ])
      this.emit("message", { payload: Buffer.from(JSON.stringify(message)) });
  }
}

// one entry per MqttClient.connect, the report connection first and the identify after it
const connects: { resolve: (client: FakeMqtt) => void; reject: (e: Error) => void }[] = [];
mock.method(
  MqttClient,
  "connect",
  () => new Promise<FakeMqtt>((resolve, reject) => connects.push({ resolve, reject }))
);

const printers: BambuPrinter[] = [];

const setUpPrinter = (camera = "chamber") => {
  storage.clear();
  for (const [key, value] of Object.entries({ host: "192.0.2.1", accessCode: "12345678", camera }))
    storage.set(key, value);
  Object.assign(state, { name: "Printer", interfaces: ["DeviceProvider"] });
  const printer = new BambuPrinter(SERIAL);
  printers.push(printer);
  connects.length = 0;
  discovered.length = 0;
  logged.length = 0;
  return printer;
};

afterEach(() => {
  for (const printer of printers.splice(0)) printer.release();
  connects.length = 0;
});

test("a printer released during an identify is not registered again", async () => {
  const printer = setUpPrinter();
  await printer.putSetting("host", "192.0.2.2");
  const clients = connects.map((connect) => {
    const client = new FakeMqtt();
    connect.resolve(client);
    return client;
  });
  await settled();
  printer.release();
  for (const client of clients) client.answerIdentify();
  await settled();
  assert.deepEqual(discovered, []);
});

test("an identify that fails for settings changed since is not logged", async () => {
  const printer = setUpPrinter();
  await printer.putSetting("host", "192.0.2.2");
  const [, identify] = connects;
  assert.ok(identify);
  await printer.putSetting("accessCode", "87654321");
  identify.reject(new Error("printer refused the mqtt login: bad username or password"));
  await settled();
  assert.deepEqual(logged, []);
});

test("configure stores every value and connects once", async () => {
  const printer = setUpPrinter();
  await printer.configure({
    host: "192.0.2.2",
    accessCode: "87654321",
    camera: "rtsp",
    skipCertificateCheck: true
  });
  assert.deepEqual(Object.fromEntries(storage), {
    host: "192.0.2.2",
    accessCode: "87654321",
    camera: "rtsp",
    skipCertificateCheck: "true"
  });
  assert.equal(connects.length, 1);
  assert.deepEqual(
    discovered.map((device) => device.nativeId),
    [`${SERIAL}-light`]
  );
});

test("a failed register on a camera change is logged, not left unhandled", async () => {
  const printer = setUpPrinter();
  mock.method(
    deviceManager,
    "onDeviceDiscovered",
    async () => {
      throw new Error("rpc closed");
    },
    { times: 1 }
  );
  await printer.putSetting("camera", "rtsp");
  await settled();
  assert.deepEqual(logged, ["printer register: rpc closed"]);
});

test("a stream nobody opens stops the chamber client after the idle time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(ChamberClient.prototype, "start", () => {});
  const stop = t.mock.method(ChamberClient.prototype, "stop", () => {});
  const printer = setUpPrinter();
  await printer.getVideoStream();
  t.mock.timers.tick(60000);
  assert.equal(stop.mock.callCount(), 1);
});

test("a stream request after a failed listen listens again", async (t) => {
  t.mock.method(ChamberClient.prototype, "start", () => {});
  t.mock.method(
    FrameFeed.prototype,
    "listen",
    async () => {
      throw new Error("listen EMFILE");
    },
    { times: 1 }
  );
  const printer = setUpPrinter();
  await assert.rejects(printer.getVideoStream(), /listen EMFILE/);
  const input: unknown = await printer.getVideoStream();
  assert.ok(input && typeof input === "object" && "url" in input);
  assert.match(String(input.url), /^http:\/\/127\.0\.0\.1:\d+\/$/);
});

test("a snapshot with no frame names the camera and the timeout", async (t) => {
  const expired = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => expired.signal);
  t.mock.method(ChamberClient.prototype, "start", () => {});
  const printer = setUpPrinter();
  const picture = printer.takePicture();
  expired.abort();
  await assert.rejects(picture, /chamber camera sent no frame within 10s/);
  assert.deepEqual(timeout.mock.calls[0]?.arguments, [10000]);
});

test("address and access code are stored trimmed", async () => {
  const printer = setUpPrinter();
  await printer.putSetting("host", " 192.0.2.2 ");
  await printer.putSetting("accessCode", "87654321\n");
  assert.equal(storage.get("host"), "192.0.2.2");
  assert.equal(storage.get("accessCode"), "87654321");
});

test("the camera setting refuses a value outside its choices", async () => {
  const printer = setUpPrinter("rtsp");
  await assert.rejects(printer.putSetting("camera", "RTSP"), /camera must be chamber or rtsp/);
  await settled();
  assert.equal(storage.get("camera"), "rtsp");
  assert.deepEqual(discovered, []);
});

test("createDevice refuses a camera outside its choices", async () => {
  const provider = new BambuProvider();
  await assert.rejects(
    provider.createDevice({ host: "192.0.2.1", accessCode: "12345678", camera: "RTSP" }),
    /camera must be auto, chamber or rtsp/
  );
  assert.equal(connects.length, 0);
});
