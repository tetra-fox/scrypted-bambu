import { EventEmitter } from "node:events";
import type { TLSSocket } from "node:tls";

import { connectErrorMessage, connectPrinter } from "./tls.ts";

export const MQTT_PORT = 8883;
const KEEPALIVE_S = 30;
const LOGIN_TIMEOUT_MS = 10000;
// bounds what a peer can make the parser buffer for one packet
const MAX_PACKET_BYTES = 1024 * 1024;
// mqtt ends the remaining length at four bytes, a peer could continue it without end
const MAX_LENGTH_BYTES = 4;
const MALFORMED = "printer sent a malformed mqtt packet";

const CONNECT = 0x10;
const CONNACK = 0x20;
const PUBLISH = 0x30;
const SUBSCRIBE = 0x82;
const PINGREQ = 0xc0;
const DISCONNECT = 0xe0;
const CONNECT_FLAGS_USER_PASS_CLEAN = 0xc2;

const CONNACK_ERRORS: Record<number, string> = {
  1: "unacceptable protocol version",
  2: "identifier rejected",
  3: "server unavailable",
  4: "bad username or password",
  5: "not authorized"
};

const lengthPrefixed = (s: string): Buffer => {
  const bytes = Buffer.from(s);
  return Buffer.concat([Buffer.from([bytes.length >> 8, bytes.length & 0xff]), bytes]);
};

// mqtt remaining length: 7 bits per byte, high bit means another byte follows
export const encodeRemainingLength = (n: number): Buffer => {
  const out: number[] = [];
  do {
    let digit = n % 128;
    n = Math.floor(n / 128);
    if (n) digit |= 0x80;
    out.push(digit);
  } while (n);
  return Buffer.from(out);
};

const packet = (type: number, body: Buffer): Buffer =>
  Buffer.concat([Buffer.from([type]), encodeRemainingLength(body.length), body]);

export interface Packet {
  type: number;
  body: Buffer;
}

export class PacketParser {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): Packet[] {
    this.pending = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const packets: Packet[] = [];
    for (;;) {
      let length = 0;
      let multiplier = 1;
      let offset = 1;
      let byte: number;
      do {
        if (offset > MAX_LENGTH_BYTES) throw new Error(MALFORMED);
        if (offset >= this.pending.length) return packets;
        byte = this.pending.readUInt8(offset++);
        length += (byte & 0x7f) * multiplier;
        multiplier *= 128;
      } while (byte & 0x80);
      if (length > MAX_PACKET_BYTES)
        throw new Error(`printer sent an mqtt packet over ${MAX_PACKET_BYTES} bytes`);
      if (this.pending.length < offset + length) return packets;
      packets.push({
        type: this.pending.readUInt8(0) >> 4,
        body: this.pending.subarray(offset, offset + length)
      });
      this.pending = this.pending.subarray(offset + length);
    }
  }
}

export interface Message {
  topic: string;
  payload: Buffer;
}

export const parsePublish = (body: Buffer): Message | undefined => {
  if (body.length < 2) return undefined;
  const payloadStart = 2 + body.readUInt16BE(0);
  if (body.length < payloadStart) return undefined;
  return {
    topic: body.subarray(2, payloadStart).toString(),
    payload: body.subarray(payloadStart)
  };
};

export class MqttClient extends EventEmitter<{ message: [Message]; error: [Error]; close: [] }> {
  private readonly socket: TLSSocket;
  private readonly parser = new PacketParser();
  private packetId = 1;
  private pinger?: NodeJS.Timeout;

  private constructor(socket: TLSSocket) {
    super();
    this.socket = socket;
  }

  // the printer's broker takes username bblp and the lan access code
  static connect(
    host: string,
    accessCode: string,
    serial: string,
    verify: boolean
  ): Promise<MqttClient> {
    return new Promise((resolve, reject) => {
      const socket = connectPrinter(host, MQTT_PORT, serial, verify);
      const client = new MqttClient(socket);
      // accepted lasts until the chunk holding the connack is read, so an error from a later
      // packet in it rejects the login while the caller has no listeners on the client yet
      let phase: "login" | "accepted" | "open" = "login";
      // the login gets a fixed deadline, a peer that trickles bytes can't extend it
      let deadline = setTimeout(
        () => socket.destroy(new Error("printer did not answer the mqtt login")),
        LOGIN_TIMEOUT_MS
      );
      // the broker answers every ping, so nothing read for 1.5x the keepalive is a dead link.
      // socket.setTimeout can't tell, the pings reset it too
      const heard = () => {
        clearTimeout(deadline);
        deadline = setTimeout(
          () =>
            socket.destroy(new Error(`printer sent nothing over mqtt for ${KEEPALIVE_S * 1.5}s`)),
          KEEPALIVE_S * 1500
        );
      };
      const receive = ({ type, body }: Packet) => {
        if (type === PUBLISH >> 4) {
          const message = parsePublish(body);
          if (message) client.emit("message", message);
          else socket.destroy(new Error(MALFORMED));
          return;
        }
        if (type !== CONNACK >> 4) return;
        if (phase !== "login" || body.length < 2) {
          socket.destroy(new Error(MALFORMED));
          return;
        }
        const code = body.readUInt8(1);
        if (code !== 0) {
          socket.destroy();
          reject(
            new Error(`printer refused the mqtt login: ${CONNACK_ERRORS[code] ?? `code ${code}`}`)
          );
          return;
        }
        phase = "accepted";
      };
      socket.on("error", (e) => {
        if (phase === "open") client.emit("error", e);
        else reject(new Error(connectErrorMessage(e), { cause: e }));
      });
      socket.on("secureConnect", () => {
        const header = Buffer.concat([
          lengthPrefixed("MQTT"),
          Buffer.from([4, CONNECT_FLAGS_USER_PASS_CLEAN, 0, KEEPALIVE_S])
        ]);
        const payload = Buffer.concat([
          lengthPrefixed(`scrypted-${process.pid}-${Date.now()}`),
          lengthPrefixed("bblp"),
          lengthPrefixed(accessCode)
        ]);
        socket.write(packet(CONNECT, Buffer.concat([header, payload])));
      });
      socket.on("data", (chunk: Buffer) => {
        if (phase === "open") heard();
        let packets: Packet[];
        try {
          packets = client.parser.push(chunk);
        } catch (e) {
          if (!(e instanceof Error)) throw e;
          socket.destroy(e);
          return;
        }
        for (const received of packets) {
          // the packet before this one ended the connection
          if (socket.destroyed) return;
          receive(received);
        }
        if (phase !== "accepted" || socket.destroyed) return;
        phase = "open";
        heard();
        client.pinger = setInterval(
          () => socket.write(packet(PINGREQ, Buffer.alloc(0))),
          KEEPALIVE_S * 1000
        );
        resolve(client);
      });
      socket.on("close", () => {
        clearInterval(client.pinger);
        clearTimeout(deadline);
        // no effect once the login was accepted or refused
        reject(new Error("printer closed the mqtt connection before answering the login"));
        client.emit("close");
      });
    });
  }

  subscribe(topic: string) {
    const id = this.packetId++;
    this.socket.write(
      packet(
        SUBSCRIBE,
        Buffer.concat([Buffer.from([id >> 8, id & 0xff]), lengthPrefixed(topic), Buffer.from([0])])
      )
    );
  }

  publish(topic: string, payload: string) {
    this.socket.write(
      packet(PUBLISH, Buffer.concat([lengthPrefixed(topic), Buffer.from(payload)]))
    );
  }

  end() {
    clearInterval(this.pinger);
    this.socket.end(packet(DISCONNECT, Buffer.alloc(0)));
    // an unreachable printer never answers the fin, so the socket is not left to it
    this.socket.destroySoon();
  }
}
