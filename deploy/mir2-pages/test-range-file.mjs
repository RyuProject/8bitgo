import assert from "node:assert/strict";
import {RangeFile} from "./src/assets.js?v=range-file-test";

const requests = [];
const file = new RangeFile("https://assets.example/Map/test.map", {
  chunkSize:4,
  fetchImpl:async (url, options) => {
    requests.push({url, range:options.headers.Range});
    return new Response(new Uint8Array([0, 1, 2, 3]), {
      status:206,
      headers:{"Content-Range":"bytes 0-3/8"},
    });
  },
});
assert.deepEqual([...await file.read(1, 2)], [1, 2], "valid partial responses return only the requested bytes");
assert.deepEqual(requests, [{url:"https://assets.example/Map/test.map",range:"bytes=0-3"}]);
assert.equal(file.length, 8, "the response total is retained for later map bounds checks");

let cancelled = false;
const ignoredRange = new RangeFile("https://assets.example/Map/large.map", {
  chunkSize:4,
  fetchImpl:async () => ({
    status:200,
    headers:{get:() => null},
    body:new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(5));
      },
      cancel() { cancelled = true; },
    }),
  }),
});
await assert.rejects(ignoredRange.read(0, 1), /没有启用 Range 分段读取/);
assert.equal(cancelled, true, "a proxy without Content-Length is cancelled once it exceeds the requested chunk size");

const stalled = new RangeFile("https://assets.example/Map/stalled.map", {
  chunkSize:4,
  timeoutMs:15,
  fetchImpl:(_url, {signal}) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")), {once:true});
  }),
});
await assert.rejects(stalled.read(0, 1), /资源请求超时（15ms）/);

const stalledBody = new RangeFile("https://assets.example/Map/stalled-body.map", {
  chunkSize:4,
  timeoutMs:15,
  fetchImpl:async (_url, {signal}) => ({
    status:206,
    headers:{get:() => "bytes 0-3/8"},
    body:new ReadableStream({
      start(controller) {
        signal.addEventListener("abort", () => controller.error(new Error("aborted")), {once:true});
      },
    }),
  }),
});
await assert.rejects(stalledBody.read(0, 1), /资源请求超时（15ms）/);

console.log("Range reads validate bounds, cancel oversized bodies, and time out stalled headers or bodies.");
