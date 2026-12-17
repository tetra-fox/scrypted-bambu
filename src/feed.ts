import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";

const BOUNDARY = "frame";

export class FrameFeed {
  private readonly server: Server;
  private readonly clients = new Set<ServerResponse>();
  private readonly onClientCount: (count: number) => void;
  private readonly paceMs: number;
  private readonly staleMs: number;
  private latest?: Buffer;
  private latestAt = 0;
  private pacer?: NodeJS.Timeout;

  constructor(onClientCount: (count: number) => void, paceMs: number, staleMs: number) {
    this.onClientCount = onClientCount;
    this.paceMs = paceMs;
    this.staleMs = staleMs;
    this.server = createServer((_, response) => {
      response.writeHead(200, {
        "Content-Type": `multipart/x-mixed-replace; boundary=${BOUNDARY}`,
        "Cache-Control": "no-cache",
        "Connection": "close"
      });
      this.clients.add(response);
      response.on("close", () => {
        // close() has already dropped the reader
        if (!this.clients.delete(response)) return;
        if (!this.clients.size) this.stopPacing();
        this.onClientCount(this.clients.size);
      });
      // lets ffmpeg probe without waiting for the next frame
      const frame = this.fresh();
      if (frame) this.write(response, frame);
      this.startPacing();
      this.onClientCount(this.clients.size);
    });
  }

  async listen(): Promise<number> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string")
      throw new Error("frame feed did not get a tcp port");
    return address.port;
  }

  push(frame: Buffer) {
    this.latest = frame;
    this.latestAt = Date.now();
  }

  // ffmpeg writes the -r duplicates for a gap only once the next frame arrives, so frames
  // forwarded as they come reach live players as a burst then silence
  private startPacing() {
    if (this.pacer) return;
    this.pacer = setInterval(() => {
      const frame = this.fresh();
      if (frame) this.broadcast(frame);
    }, this.paceMs);
  }

  private fresh(): Buffer | undefined {
    return Date.now() - this.latestAt < this.staleMs ? this.latest : undefined;
  }

  private stopPacing() {
    clearInterval(this.pacer);
    this.pacer = undefined;
  }

  private broadcast(frame: Buffer) {
    for (const client of this.clients) {
      // a stalled reader misses frames rather than buffering them
      if (!client.writableNeedDrain) this.write(client, frame);
    }
  }

  private write(response: ServerResponse, frame: Buffer) {
    response.write(
      `--${BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: ${frame.length}\r\n\r\n`
    );
    response.write(frame);
    response.write("\r\n");
  }

  close() {
    this.stopPacing();
    const readers = [...this.clients];
    this.clients.clear();
    for (const reader of readers) reader.destroy();
    this.server.close();
  }
}
