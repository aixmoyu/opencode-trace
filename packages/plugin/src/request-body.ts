import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate } from "node:zlib";

const decodeGzip = promisify(gunzip);
const decodeBrotli = promisify(brotliDecompress);
const decodeDeflate = promisify(inflate);
const limits = { maxOutputLength: 64 * 1024 * 1024 };

// OpenCode's provider hook can receive already-compressed bytes. Only read
// the clone so that the original headers and body still match on the wire.
export async function readRequestText(request: Request): Promise<string> {
  const bytes = new Uint8Array(await request.clone().arrayBuffer());
  if (!bytes.length) return "";
  const encoding = request.headers.get("content-encoding")?.trim().toLowerCase();
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    return utf8.decode(await decodeGzip(bytes, limits));
  }
  if (!encoding || encoding === "identity") return utf8.decode(bytes);

  // Some transports retain Content-Encoding after decoding the JSON.
  const prefix = new TextDecoder().decode(bytes.subarray(0, 64)).trimStart();
  if (prefix.startsWith("{") || prefix.startsWith("[")) {
    try {
      const text = utf8.decode(bytes);
      JSON.parse(text);
      return text;
    } catch {
      // A compressed stream can coincidentally start with a JSON delimiter.
    }
  }
  if (encoding === "br") return utf8.decode(await decodeBrotli(bytes, limits));
  if (encoding === "deflate") return utf8.decode(await decodeDeflate(bytes, limits));
  throw new Error("Invalid or unsupported request encoding");
}
