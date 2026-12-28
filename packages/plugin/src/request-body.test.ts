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
