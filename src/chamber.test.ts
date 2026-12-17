import assert from "node:assert/strict";
import { syncBuiltinESMExports } from "node:module";
import { Duplex } from "node:stream";
import { test, type TestContext } from "node:test";
import tls from "node:tls";

import { ChamberClient, FrameParser, authPacket } from "./chamber.ts";

const frame = (jpeg: Buffer) => {
  const header = Buffer.alloc(16);
  header.writeUInt32LE(jpeg.length, 0);
  return Buffer.concat([header, jpeg]);
};

const jpegA = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const jpegB = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 9, 9, 0xff, 0xd9]);

test("auth packet layout", () => {
  const p = authPacket("33569522");
  assert.equal(p.length, 80);
  assert.equal(p.readUInt32LE(0), 0x40);
  assert.equal(p.readUInt32LE(4), 0x3000);
  assert.equal(p.readUInt32LE(8), 0);
  assert.equal(p.readUInt32LE(12), 0);
  assert.equal(p.subarray(16, 48).toString("ascii"), "bblp".padEnd(32, "\0"));
  assert.equal(p.subarray(48, 80).toString("ascii"), "33569522".padEnd(32, "\0"));
});

test("two frames in one chunk", () => {
  const parser = new FrameParser();
  const frames = parser.push(Buffer.concat([frame(jpegA), frame(jpegB)]));
  assert.deepEqual(frames, [jpegA, jpegB]);
});

test("frame split across chunks at every byte boundary", () => {
  const wire = Buffer.concat([frame(jpegA), frame(jpegB)]);
  for (let split = 1; split < wire.length; split++) {
    const parser = new FrameParser();
    const frames = [...parser.push(wire.subarray(0, split)), ...parser.push(wire.subarray(split))];
    assert.deepEqual(frames, [jpegA, jpegB], `split at ${split}`);
  }
});

test("one byte at a time", () => {
  const parser = new FrameParser();
  const frames: Buffer[] = [];
  for (const byte of frame(jpegA)) frames.push(...parser.push(Buffer.from([byte])));
  assert.deepEqual(frames, [jpegA]);
});

test("rejects a payload that is not a jpeg", () => {
  const parser = new FrameParser();
  assert.throws(() => parser.push(frame(Buffer.from([1, 2, 3, 4]))), /not a jpeg/);
});

test("rejects an impossible header length", () => {
  const parser = new FrameParser();
  assert.throws(() => parser.push(frame(Buffer.alloc(0))), /out of sync/);
});

test("rejects a header that claims a frame over the size cap", () => {
  const parser = new FrameParser();
  const header = Buffer.alloc(16);
  header.writeUInt32LE(0xffffffff, 0);
  assert.throws(() => parser.push(header), /out of sync/);
});

class FakeSocket extends Duplex {
  override _read() {}
  override _write(_chunk: Buffer, _encoding: string, done: () => void) {
    done();
  }
  // the tests emit "timeout" themselves
  setTimeout() {}
}

// stands in for the printer. the client only uses the stream side of its tls socket
const fakePrinter = (t: TestContext) => {
  const sockets: FakeSocket[] = [];
  const errors: string[] = [];
  t.mock.method(tls, "connect", () => {
    const socket = new FakeSocket();
    sockets.push(socket);
    return socket;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const console = {
    ...globalThis.console,
    error: (...args: string[]) => errors.push(args.join(" "))
  };
  const client = new ChamberClient("127.0.0.1", "33569522", "serial", false, console);
  t.after(() => client.stop());
  return { client, sockets, errors };
};

// events.once would reject on the error that precedes the close
const closed = (socket: FakeSocket) =>
  new Promise<void>((resolve) => socket.once("close", () => resolve()));

test("a frame that fails to parse is the only error logged", async (t) => {
  const { client, sockets, errors } = fakePrinter(t);
  client.start();
  const [socket] = sockets;
  assert.ok(socket);
  socket.emit("secureConnect");
  socket.push(frame(Buffer.from([1, 2, 3, 4])));
  await closed(socket);
  assert.deepEqual(errors, ["chamber camera: frame is not a jpeg, stream is out of sync"]);
});

test("a timeout before the handshake reports an unreachable printer", async (t) => {
  const { client, sockets, errors } = fakePrinter(t);
  client.start();
  const [socket] = sockets;
  assert.ok(socket);
  socket.emit("timeout");
  await closed(socket);
  assert.deepEqual(errors, ["chamber camera: printer did not answer on port 6000 within 15s"]);
});

test("a timeout after the handshake points at the stream slots", async (t) => {
  const { client, sockets, errors } = fakePrinter(t);
  client.start();
  const [socket] = sockets;
  assert.ok(socket);
  socket.emit("secureConnect");
  socket.emit("timeout");
  await closed(socket);
  assert.equal(errors.length, 2);
  assert.match(errors[0] ?? "", /stream slots/);
  assert.equal(errors[1], "chamber camera: no frames for 15s");
});

test("stop in a frame listener holds back the rest of the chunk", async (t) => {
  const { client, sockets } = fakePrinter(t);
  const seen: Buffer[] = [];
  client.on("frame", (jpeg) => {
    seen.push(jpeg);
    client.stop();
  });
  client.start();
  const [socket] = sockets;
  assert.ok(socket);
  socket.push(Buffer.concat([frame(jpegA), frame(jpegB)]));
  await closed(socket);
  assert.deepEqual(seen, [jpegA]);
  assert.deepEqual(client.latest, jpegA);
});

test("stop resets the reconnect backoff", async (t) => {
  const { client, sockets } = fakePrinter(t);
  client.start();
  for (const delay of [2000, 4000, 8000]) {
    const socket = sockets[sockets.length - 1];
    assert.ok(socket);
    socket.destroy(new Error("refused"));
    await closed(socket);
    t.mock.timers.tick(delay);
  }
  assert.equal(sockets.length, 4);
  client.stop();
  client.start();
  const socket = sockets[sockets.length - 1];
  assert.ok(socket);
  socket.destroy(new Error("refused"));
  await closed(socket);
  t.mock.timers.tick(2000);
  assert.equal(sockets.length, 6);
});

test("start opens one connection and stop cancels the reconnect", async (t) => {
  const { client, sockets } = fakePrinter(t);
  client.start();
  client.start();
  assert.equal(sockets.length, 1);
  const [socket] = sockets;
  assert.ok(socket);
  socket.destroy(new Error("refused"));
  await closed(socket);
  // the client is waiting to retry
  client.start();
  assert.equal(sockets.length, 1);
  client.stop();
  t.mock.timers.tick(30000);
  assert.equal(sockets.length, 1);
});
