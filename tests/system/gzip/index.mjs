import { gzipSync } from "node:zlib";

// Run before the recorder, as a provider that compresses its wire request would.
export default {
  id: "test.gzip",
  async setup(ctx) {
    await ctx.session.hook("http.request", async (event) => {
      const { request } = event;
      if (request.headers.get("content-encoding") === "gzip") return;
      const headers = new Headers(request.headers);
      headers.set("content-encoding", "gzip");
      headers.delete("content-length");
      event.request = new Request(request, {
        headers,
        body: gzipSync(await request.clone().arrayBuffer()),
      });
    });
  },
};
