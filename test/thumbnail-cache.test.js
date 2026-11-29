import test from "node:test";
import assert from "node:assert/strict";
import { createThumbnailCache } from "../src/services/thumbnail-cache.js";
test("thumbnail cache coalesces requests, evicts to byte limit and retries failures", async () => {
  const cache = createThumbnailCache({ maxBytes: 4 });
  let calls = 0;
  const load = async () => {
    calls++;
    return Buffer.from("abc");
  };
  await Promise.all([cache("a", load), cache("a", load)]);
  assert.equal(calls, 1);
  await cache("a", load);
  assert.equal(calls, 1);
  await cache("b", load);
  await cache("a", load);
  assert.equal(calls, 3);
  await assert.rejects(
    cache("bad", async () => {
      throw Error("offline");
    }),
  );
  assert.equal((await cache("bad", load)).toString(), "abc");
});
