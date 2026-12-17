import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { get, type IncomingMessage } from "node:http";
import { test, type TestContext } from "node:test";

import { FrameFeed } from "./feed.ts";

const PACE_MS = 20;
const STALE_MS = 100;

// a part that never comes leaves the reader waiting on an open response, so the bound
// turns that hang into a failure. it only acts on a test that would not finish
const BOUNDED = { timeout: 2000 };

const jpegA = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
const jpegB = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 9, 9, 0xff, 0xd9]);

// the mocked clock and interval make ticks and staleness exact, and reading parts off the
// response in order leaves nothing that depends on how fast the socket is
const startFeed = (t: TestContext, staleMs: number) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const counts = new EventEmitter<{ count: [number] }>();
  const feed = new FrameFeed((count) => counts.emit("count", count), PACE_MS, staleMs);
  t.after(() => feed.close());
  return { feed, counts };
};

// resolves once the feed has the reader. node sends the response head with the first part,
// so the response itself can come much later
const attach = async (feed: FrameFeed, counts: EventEmitter<{ count: [number] }>) => {
  const request = get(`http://127.0.0.1:${await feed.listen()}/`);
  const response = new Promise<IncomingMessage>((resolve) => request.once("response", resolve));
  await once(counts, "count");
  return { response };
};

// reads up to the first part equal to last, so a script that ends on a frame of its own
// fails the comparison on a missing earlier part. a missing last part runs into BOUNDED
const readUntil = async (response: IncomingMessage, last: Buffer): Promise<Buffer[]> => {
  const parts: Buffer[] = [];
  let body = Buffer.alloc(0);
  for await (const chunk of response) {
    body = Buffer.concat([body, chunk]);
    for (;;) {
      const head = /^--frame\r\nContent-Type: image\/jpeg\r\nContent-Length: (\d+)\r\n\r\n/.exec(
        body.toString("latin1")
      );
      if (!head) break;
      const end = head[0].length + Number(head[1]);
      if (body.length < end + 2) break;
      const part = body.subarray(head[0].length, end);
      parts.push(part);
      if (part.equals(last)) return parts;
      body = body.subarray(end + 2);
    }
  }
  throw new Error(`response ended after ${parts.length} parts`);
};

// one interval period per call, since a longer tick runs every callback at its end time
const tick = (t: TestContext, times: number) => {
  for (let i = 0; i < times; i++) t.mock.timers.tick(PACE_MS);
};

test("each tick sends the latest frame", BOUNDED, async (t) => {
  const { feed, counts } = startFeed(t, Infinity);
  feed.push(jpegA);
  const { response } = await attach(feed, counts);
  tick(t, 2);
  feed.push(jpegA);
  feed.push(jpegB);
  tick(t, 1);
  const reader = await response;
  // one on connect, then one per tick
  assert.deepEqual(await readUntil(reader, jpegB), [jpegA, jpegA, jpegA, jpegB]);
});

test("pacing stops when the last reader leaves", BOUNDED, async (t) => {
  const { feed, counts } = startFeed(t, Infinity);
  feed.push(jpegA);
  const { response } = await attach(feed, counts);
  const reader = await response;
  const left = once(counts, "count");
  reader.destroy();
  assert.deepEqual(await left, [0]);
  // bracket access reaches the private field and still fails to compile if it is renamed
  assert.equal(feed["pacer"], undefined);
});

test("pacing stops once the latest frame is stale", BOUNDED, async (t) => {
  const { feed, counts } = startFeed(t, STALE_MS);
  feed.push(jpegA);
  const { response } = await attach(feed, counts);
  // the ticks at 20, 40, 60 and 80 ms find the frame fresh, the next three find it stale
  tick(t, 7);
  feed.push(jpegB);
  tick(t, 1);
  const reader = await response;
  assert.deepEqual(await readUntil(reader, jpegB), [jpegA, jpegA, jpegA, jpegA, jpegA, jpegB]);
});

test("a reader that connects to a stale frame waits for the next one", BOUNDED, async (t) => {
  const { feed, counts } = startFeed(t, STALE_MS);
  feed.push(jpegA);
  t.mock.timers.tick(STALE_MS);
  const { response } = await attach(feed, counts);
  feed.push(jpegB);
  tick(t, 1);
  const reader = await response;
  assert.deepEqual(await readUntil(reader, jpegB), [jpegB]);
});

test("a closed feed reports no reader count", BOUNDED, async (t) => {
  const { feed, counts } = startFeed(t, Infinity);
  feed.push(jpegA);
  const { response } = await attach(feed, counts);
  const reader = await response;
  const reported: number[] = [];
  counts.on("count", (count) => reported.push(count));
  // the feed's close handler for the reader runs before the reader sees the connection end.
  // events.once would reject on the reset that precedes the close
  const ended = new Promise<void>((resolve) => reader.once("close", () => resolve()));
  reader.on("error", () => {});
  feed.close();
  await ended;
  assert.deepEqual(reported, []);
});
