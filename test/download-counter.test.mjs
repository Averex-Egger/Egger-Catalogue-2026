import test from "node:test";
import assert from "node:assert/strict";
import { readFile, access } from "node:fs/promises";
import vm from "node:vm";
import { createHandler, incrementCounter, COUNTER_KEY, CLEAF_COUNTER_KEY } from "../lib/download-counter.mjs";

const origin = "https://averex.netlify.app";

function memoryStore() {
  const values = new Map();
  const versions = new Map();
  return {
    async getWithMetadata(key, options) {
      assert.ok([COUNTER_KEY, CLEAF_COUNTER_KEY].includes(key));
      assert.equal(options.consistency, "strong");
      const value = values.get(key);
      return value ? { data: structuredClone(value), etag: String(versions.get(key)) } : null;
    },
    async setJSON(key, data, options) {
      assert.ok([COUNTER_KEY, CLEAF_COUNTER_KEY].includes(key));
      const value = values.get(key);
      const version = versions.get(key) ?? 0;
      if ((options.onlyIfNew && value) ||
          (options.onlyIfMatch !== undefined && options.onlyIfMatch !== String(version))) {
        return { modified: false };
      }
      assert.equal(options.metadata.total, data.total);
      values.set(key, structuredClone(data));
      versions.set(key, version + 1);
      return { modified: true, etag: String(version + 1) };
    },
    read(key = COUNTER_KEY) { return values.get(key) ?? null; },
  };
}

function request({ method = "POST", body = "download", headers = {}, url = origin } = {}) {
  return new Request(`${url}/.netlify/functions/track-download`, {
    method,
    headers: { origin, "content-type": "text/plain", ...headers },
    ...(!["GET", "HEAD"].includes(method) ? { body } : {}),
  });
}

test("creates a private aggregate count, returns no count or cookies", async () => {
  const store = memoryStore();
  const handler = createHandler(() => store);
  for (let i = 0; i < 2; i++) {
    const result = await handler(request());
    assert.equal(result.status, 204);
    assert.equal(await result.text(), "");
    assert.equal(result.headers.get("set-cookie"), null);
    assert.equal(result.headers.get("cache-control"), "no-store");
  }
  assert.equal(store.read().total, 2);
  assert.deepEqual(Object.keys(store.read()).sort(), ["metric", "startedAt", "total", "updatedAt"]);
});

test("concurrent clicks are not lost", async () => {
  const store = memoryStore();
  await Promise.all(Array.from({ length: 20 }, () => incrementCounter(store)));
  assert.equal(store.read().total, 20);
});

test("GET, HEAD and reset attempts cannot read or change totals", async () => {
  const handler = createHandler(() => { throw new Error("Must not access storage"); });
  for (const method of ["GET", "HEAD", "DELETE", "PUT", "OPTIONS"]) {
    const result = await handler(request({ method }));
    assert.equal(result.status, 405);
    assert.equal(await result.text(), "");
  }
});

test("rejects cross-site, missing origin, preview and malformed events before storage", async () => {
  const handler = createHandler(() => { throw new Error("Must not access storage"); });
  const cases = [
    [{ headers: { origin: "https://other.example" } }, 403],
    [{ headers: { origin: "null" } }, 403],
    [{ headers: { "sec-fetch-site": "cross-site" } }, 403],
    [{ url: "https://preview.netlify.app" }, 403],
    [{ headers: { "content-type": "application/json" } }, 415],
    [{ body: "view" }, 400],
    [{ body: "" }, 400],
    [{ body: "x".repeat(1024) }, 400],
  ];
  for (const [options, status] of cases) {
    assert.equal((await handler(request(options))).status, status);
  }
  const missingOrigin = request();
  missingOrigin.headers.delete("origin");
  assert.equal((await handler(missingOrigin)).status, 403);
});

test("storage failure returns a generic error, never a count", async () => {
  const handler = createHandler(() => { throw new Error("sensitive storage details"); });
  const response = await handler(request());
  assert.equal(response.status, 503);
  assert.equal(await response.text(), "");
});

test("invalid stored data is not silently overwritten", async () => {
  let writes = 0;
  const store = {
    getWithMetadata: async () => ({ data: { total: -1 }, etag: "1" }),
    setJSON: async () => { writes++; },
  };
  await assert.rejects(incrementCounter(store), /Invalid stored counter/);
  assert.equal(writes, 0);
});

test("compare-and-swap conflicts retry without unconditional writes", async () => {
  let attempts = 0;
  const store = {
    getWithMetadata: async () => ({ data: { total: 4 }, etag: "v4" }),
    setJSON: async (_key, data, options) => {
      assert.equal(data.total, 5);
      assert.equal(options.onlyIfMatch, "v4");
      attempts++;
      return { modified: attempts === 3 };
    },
  };
  await incrementCounter(store);
  assert.equal(attempts, 3);
});

test("CLEAF increments independently while existing EGGER count is preserved", async () => {
  const store = memoryStore();
  const handler = createHandler(() => store);
  for (let i = 0; i < 3; i++) {
    assert.equal((await handler(request())).status, 204);
  }
  const startedAt = store.read(COUNTER_KEY).startedAt;
  assert.equal((await handler(request({ body: "download:cleaf" }))).status, 204);
  assert.equal((await handler(request({ body: "download:cleaf" }))).status, 204);
  assert.equal(store.read(COUNTER_KEY).total, 3);
  assert.equal(store.read(COUNTER_KEY).startedAt, startedAt);
  assert.equal(store.read(CLEAF_COUNTER_KEY).total, 2);
  assert.equal((await handler(request({ body: "download:egger" }))).status, 204);
  assert.equal(store.read(COUNTER_KEY).total, 4);
  assert.equal(store.read(CLEAF_COUNTER_KEY).total, 2);
});

test("frontend independently counts both catalogue downloads without stopping navigation", async () => {
  const source = await readFile(new URL("../download-tracking.js", import.meta.url), "utf8");
  let clock = 1000;
  const handlers = {};
  const calls = [];
  const buttons = ["egger", "cleaf"].map((catalogue) => ({
    dataset: { catalogue },
    addEventListener(event, handler) {
      assert.equal(event, "click");
      handlers[catalogue] = handler;
    },
  }));
  vm.runInNewContext(source, {
    document: {
      querySelectorAll(selector) {
        assert.equal(selector, ".button-download");
        return buttons;
      },
    },
    Date: { now: () => clock },
    fetch: (...args) => { calls.push(args); return Promise.reject(new Error("offline")); },
  });
  assert.equal(calls.length, 0);
  assert.doesNotThrow(() => handlers.egger());
  assert.doesNotThrow(() => handlers.cleaf());
  handlers.egger();
  handlers.cleaf();
  assert.equal(calls.length, 2);
  assert.equal(calls[0][1].body, "download");
  assert.equal(calls[1][1].body, "download:cleaf");
  clock += 1100;
  handlers.cleaf();
  assert.equal(calls.length, 3);
  for (const [url, options] of calls) {
    assert.equal(url, "/.netlify/functions/track-download");
    assert.equal(options.keepalive, true);
    assert.equal(options.credentials, "omit");
    assert.equal(options.referrerPolicy, "no-referrer");
  }
  await new Promise((resolve) => setImmediate(resolve));
});

test("frontend tolerates missing buttons and unavailable fetch", async () => {
  const source = await readFile(new URL("../download-tracking.js", import.meta.url), "utf8");
  assert.doesNotThrow(() => vm.runInNewContext(source, {
    document: { querySelectorAll: () => [] },
  }));
  let click;
  vm.runInNewContext(source, {
    document: { querySelectorAll: () => [{
      dataset: { catalogue: "cleaf" },
      addEventListener: (_event, fn) => { click = fn; },
    }] },
  });
  assert.doesNotThrow(() => click());
});

test("page contains one tracker and both PDFs have download, viewer and direct links", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.equal((html.match(/src="download-tracking\.js"/g) || []).length, 1);
  const links = [...html.matchAll(/(?:href|src)="([^"]+\.pdf)"/g)];
  for (const pdf of ["Averex%20Catalogue%202026.pdf", "CLEAF%20Catalogue.pdf"]) {
    assert.ok(html.includes(`src="${pdf}"`), `Missing viewer for ${pdf}`);
    assert.ok(html.includes(`href="${pdf}" target="_blank"`), `Missing direct link for ${pdf}`);
  }
  assert.equal(links.length, 6);
  for (const [, href] of links) {
    await access(new URL(`../${decodeURIComponent(href)}`, import.meta.url));
  }
});

test("redesign preserves the download button and has valid images and section links", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  assert.equal((html.match(/class="button button-download[^"]*" data-catalogue=/g) || []).length, 2);
  assert.match(html, /data-catalogue="egger"/);
  assert.match(html, /data-catalogue="cleaf"/);
  assert.match(html, /<html lang="sq">/);
  const images = [...html.matchAll(/<img\s[^>]*src="([^"]+)"[^>]*>/g)];
  assert.equal(images.length, 5);
  for (const [tag, src] of images) {
    assert.match(tag, /alt="[^"]+"/);
    await access(new URL(`../${src}`, import.meta.url));
  }
  for (const [, anchor] of html.matchAll(/href="#([^"]+)"/g)) {
    assert.ok(html.includes(`id="${anchor}"`), `Missing section: ${anchor}`);
  }
});

test("build publishes both actual catalogue PDFs", async () => {
  const build = await readFile(new URL("../scripts/build.mjs", import.meta.url), "utf8");
  assert.ok(build.includes("Averex Catalogue 2026.pdf"));
  assert.ok(build.includes("CLEAF Catalogue.pdf"));
  await access(new URL("../Averex Catalogue 2026.pdf", import.meta.url));
  await access(new URL("../CLEAF Catalogue.pdf", import.meta.url));
});
