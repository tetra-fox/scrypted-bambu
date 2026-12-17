import assert from "node:assert/strict";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { type TestContext, test } from "node:test";
import tls, { type TLSSocket } from "node:tls";

import { MqttClient, PacketParser, encodeRemainingLength, parsePublish } from "./mqtt.ts";

test("remaining length encoding at the byte boundaries", () => {
  assert.deepEqual([...encodeRemainingLength(0)], [0]);
  assert.deepEqual([...encodeRemainingLength(127)], [127]);
  assert.deepEqual([...encodeRemainingLength(128)], [0x80, 1]);
  assert.deepEqual([...encodeRemainingLength(16383)], [0xff, 0x7f]);
  assert.deepEqual([...encodeRemainingLength(16384)], [0x80, 0x80, 1]);
});

const publish = (topic: string, payload: string) => {
  const body = Buffer.concat([
    Buffer.from([0, topic.length]),
    Buffer.from(topic),
    Buffer.from(payload)
  ]);
  return Buffer.concat([Buffer.from([0x30]), encodeRemainingLength(body.length), body]);
};

test("a packet longer than 127 bytes split at every byte boundary", () => {
  const wire = Buffer.concat([publish("device/x/report", "a".repeat(300)), publish("t", "b")]);
  for (let split = 1; split < wire.length; split++) {
    const parser = new PacketParser();
    const packets = [...parser.push(wire.subarray(0, split)), ...parser.push(wire.subarray(split))];
    assert.equal(packets.length, 2, `split at ${split}`);
    const [first, second] = packets.map((p) => parsePublish(p.body));
    assert.ok(first && second, `split at ${split}`);
    assert.equal(first.topic, "device/x/report");
    assert.equal(first.payload.length, 300);
    assert.equal(second.payload.toString(), "b");
  }
});

test("connack is passed through with its return code", () => {
  const parser = new PacketParser();
  const [ack] = parser.push(Buffer.from([0x20, 2, 0, 5]));
  assert.ok(ack);
  assert.equal(ack.type, 2);
  assert.equal(ack.body[1], 5);
});

test("a remaining length that runs past four bytes is refused before more is buffered", () => {
  assert.throws(() => new PacketParser().push(Buffer.from([0x30, 0xff, 0xff, 0xff, 0xff])), {
    message: "printer sent a malformed mqtt packet"
  });
  assert.throws(() => new PacketParser().push(Buffer.from([0x30, 0xff, 0xff, 0xff, 0xff, 0x7f])));
});

test("a packet over the size cap is refused from its header alone", () => {
  const parser = new PacketParser();
  const atCap = Buffer.concat([Buffer.from([0x30]), encodeRemainingLength(1024 * 1024)]);
  assert.deepEqual(parser.push(atCap), []);
  const overCap = Buffer.concat([Buffer.from([0x30]), encodeRemainingLength(1024 * 1024 + 1)]);
  assert.throws(() => new PacketParser().push(overCap), {
    message: "printer sent an mqtt packet over 1048576 bytes"
  });
});

test("a publish too short for its topic is not a message", () => {
  assert.equal(parsePublish(Buffer.alloc(0)), undefined);
  assert.equal(parsePublish(Buffer.from([0])), undefined);
  assert.equal(parsePublish(Buffer.from([0, 5, 0x61, 0x62])), undefined);
  assert.deepEqual(parsePublish(Buffer.from([0, 1, 0x61])), {
    topic: "a",
    payload: Buffer.alloc(0)
  });
});

const CONNACK_ACCEPTED = [0x20, 2, 0, 0];

// swaps the tls connection for the given plain socket, the handshake is node's own
const overPlainSocket = (t: TestContext, socket: net.Socket) => {
  // only the members a net.Socket has are used before secureConnect
  t.mock.method(tls, "connect", () => socket as TLSSocket);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    socket.destroy();
  });
};

// a plain tcp peer in place of the printer's broker, which answers the login with `reply`
const login = async (t: TestContext, reply: number[]) => {
  const server = net.createServer({ allowHalfOpen: true }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const socket = net.connect(address.port, "127.0.0.1");
  socket.once("connect", () => socket.emit("secureConnect"));
  overPlainSocket(t, socket);
  const connected = MqttClient.connect("printer", "code", "serial", false);
  const peer: net.Socket = (await once(server, "connection"))[0];
  server.close();
  t.after(() => peer.destroy());
  await once(peer, "data");
  peer.write(Buffer.from(reply));
  return { connected, peer };
};

test("a connack without a return code rejects the login as malformed", async (t) => {
  const { connected } = await login(t, [0x20, 0]);
  await assert.rejects(connected, { message: "printer sent a malformed mqtt packet" });
});

test("a malformed packet next to the connack rejects the login", async (t) => {
  const { connected } = await login(t, [...CONNACK_ACCEPTED, 0x30, 0]);
  await assert.rejects(connected, { message: "printer sent a malformed mqtt packet" });
});

for (const [name, bytes] of [
  ["a publish with no topic length", [0x30, 0]],
  ["a publish with a topic length past its end", [0x30, 3, 0, 9, 0x61]],
  ["a second connack", CONNACK_ACCEPTED]
] as const) {
  test(`${name} ends the connection with an error`, async (t) => {
    const { connected, peer } = await login(t, CONNACK_ACCEPTED);
    const client = await connected;
    const error = once(client, "error");
    // events.once would reject this one with the error
    const closed = new Promise<void>((resolve) => client.once("close", resolve));
    peer.write(Buffer.from(bytes));
    const failure: Error = (await error)[0];
    assert.equal(failure.message, "printer sent a malformed mqtt packet");
    await closed;
  });
}

test("end sends the disconnect and closes without waiting for the peer", async (t) => {
  const { connected, peer } = await login(t, CONNACK_ACCEPTED);
  const client = await connected;
  const received = once(peer, "data");
  const closed = once(client, "close");
  client.end();
  assert.deepEqual([...(await received)[0]], [0xe0, 0]);
  await closed;
});

test("the login has a deadline that received bytes do not move", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const socket = new net.Socket();
  overPlainSocket(t, socket);
  const connected = MqttClient.connect("printer", "code", "serial", false);
  t.mock.timers.tick(9000);
  socket.emit("data", Buffer.from([0xd0, 0]));
  t.mock.timers.tick(1000);
  await assert.rejects(connected, { message: "printer did not answer the mqtt login" });
});
