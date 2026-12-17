import { EventEmitter } from "node:events";
import type { TLSSocket } from "node:tls";

import { connectErrorMessage, connectPrinter } from "./tls.ts";

export const CHAMBER_PORT = 6000;
const HEADER_LENGTH = 16;
// bounds what a header read out of sync can make the parser buffer
const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 30000;
// frames arrive about once a second
const SILENCE_TIMEOUT_MS = 15000;

// two magic words, eight zero bytes, username and access code each zero padded to 32
export const authPacket = (accessCode: string): Buffer => {
  const packet = Buffer.alloc(80);
  packet.writeUInt32LE(0x40, 0);
  packet.writeUInt32LE(0x3000, 4);
  packet.write("bblp", 16, 32, "ascii");
  packet.write(accessCode, 48, 32, "ascii");
  return packet;
};

// 16 byte header whose first word is the little endian jpeg length, then the jpeg
export class FrameParser {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private expected = 0;

  push(chunk: Buffer): Buffer[] {
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    // joining only once a header or a frame is complete copies each byte a fixed number
    // of times, however small the chunks are
    if (this.buffered < (this.expected || HEADER_LENGTH)) return [];
    let pending = Buffer.concat(this.chunks);
    const frames: Buffer[] = [];
    for (;;) {
      if (!this.expected) {
        if (pending.length < HEADER_LENGTH) break;
        this.expected = pending.readUInt32LE(0);
        pending = pending.subarray(HEADER_LENGTH);
        if (this.expected < 4 || this.expected > MAX_FRAME_BYTES)
          throw new Error(`frame header claims ${this.expected} bytes, stream is out of sync`);
      }
      if (pending.length < this.expected) break;
      const frame = pending.subarray(0, this.expected);
      pending = pending.subarray(this.expected);
      this.expected = 0;
      if (frame.readUInt16BE(0) !== 0xffd8 || frame.readUInt16BE(frame.length - 2) !== 0xffd9)
        throw new Error("frame is not a jpeg, stream is out of sync");
      frames.push(frame);
    }
    this.chunks = [pending];
    this.buffered = pending.length;
    return frames;
  }
}

export class ChamberClient extends EventEmitter<{ frame: [Buffer] }> {
  latest?: Buffer;
  latestAt = 0;
  private readonly host: string;
  private readonly accessCode: string;
  private readonly serial: string;
  private readonly verify: boolean;
  private readonly console: Console;
  private socket?: TLSSocket;
  private wanted = false;
  private retryDelay = RETRY_MIN_MS;
  private retryTimer?: NodeJS.Timeout;

  constructor(host: string, accessCode: string, serial: string, verify: boolean, console: Console) {
    super();
    this.host = host;
    this.accessCode = accessCode;
    this.serial = serial;
    this.verify = verify;
    this.console = console;
  }

  start() {
    this.wanted = true;
    if (!this.socket && !this.retryTimer) this.connect();
  }

  stop() {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.socket?.destroy();
    this.socket = undefined;
    this.retryDelay = RETRY_MIN_MS;
  }

  private connect() {
    const parser = new FrameParser();
    let secured = false;
    let gotFrame = false;
    let errored = false;
    const socket = connectPrinter(this.host, CHAMBER_PORT, this.serial, this.verify);
    this.socket = socket;
    socket.setTimeout(SILENCE_TIMEOUT_MS);
    socket.on("secureConnect", () => {
      secured = true;
      socket.write(authPacket(this.accessCode));
    });
    socket.on("data", (chunk: Buffer) => {
      let frames: Buffer[];
      try {
        frames = parser.push(chunk);
      } catch (e) {
        if (!(e instanceof Error)) throw e;
        socket.destroy(e);
        return;
      }
      for (const frame of frames) {
        // a listener stopped the client on the frame before this one
        if (this.socket !== socket) return;
        gotFrame = true;
        this.retryDelay = RETRY_MIN_MS;
        this.latest = frame;
        this.latestAt = Date.now();
        this.emit("frame", frame);
      }
    });
    socket.on("timeout", () => {
      if (!secured) {
        socket.destroy(
          new Error(
            `printer did not answer on port ${CHAMBER_PORT} within ${SILENCE_TIMEOUT_MS / 1000}s`
          )
        );
        return;
      }
      if (!gotFrame)
        this.console.error(
          "chamber camera: connected but the printer sent no frame, other camera clients such as bambu studio or home assistant probably hold its stream slots"
        );
      socket.destroy(new Error(`no frames for ${SILENCE_TIMEOUT_MS / 1000}s`));
    });
    socket.on("error", (e) => {
      errored = true;
      this.console.error("chamber camera:", connectErrorMessage(e));
    });
    socket.on("close", () => {
      // a newer socket may already have replaced this one
      if (this.socket !== socket) return;
      this.socket = undefined;
      if (!this.wanted) return;
      // an error has already said why
      if (!gotFrame && !errored)
        this.console.error(
          "chamber camera: printer closed the connection before sending a frame, check the access code"
        );
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        if (this.wanted) this.connect();
      }, this.retryDelay);
      this.retryDelay = Math.min(this.retryDelay * 2, RETRY_MAX_MS);
    });
  }
}
