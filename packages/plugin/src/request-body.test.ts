import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { readRequestText } from "./request-body.js";

const json = JSON.stringify({ messages: [{ role: "user", content: "你好" }] });

it.each([
  ["GZip", gzipSync(json)],
  ["", gzipSync(json)],
  ["br", brotliCompressSync(json)],
  ["deflate", deflateSync(json)],
  ["gzip", Buffer.from(json)],
])("reads a JSON body with encoding '%s' from a clone", async (encoding, data) => {
  const request = new Request("https://example.org", {
    method: "POST",
    headers: encoding ? { "content-encoding": encoding } : {},
    body: Uint8Array.from(data),
  });
  expect(await readRequestText(request)).toBe(json);
  expect(request.bodyUsed).toBe(false);
});

it.each([
  ["identity", Buffer.from([0xff])],
  ["gzip", gzipSync(Buffer.from([0xff]))],
  ["br", Buffer.from([0xff])],
  ["deflate", Buffer.from([0x78, 0x9c])],
  ["unsupported", Buffer.from("{broken")],
] as const)(
  "rejects malformed %s input without consuming the original bytes",
  async (encoding, data) => {
    const request = new Request("https://example.org", {
      method: "POST",
      headers: { "content-encoding": encoding },
      body: Uint8Array.from(data),
    });
    await expect(readRequestText(request)).rejects.toThrow();
    expect(Buffer.from(await request.arrayBuffer())).toEqual(data);
  },
);
