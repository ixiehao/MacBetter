import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkLink,
  checkLinks,
  checkLocalIconAssets,
  collectCatalogLinks,
  createHostScheduler,
  buildReport,
  renderMarkdown,
  parseArgs,
  DEFAULT_OPTIONS
} from "../check-links.mjs";

const catalog = [
  {
    id: "alpha",
    homepage: "https://example.com/alpha",
    github: "https://github.com/example/alpha",
    download: "https://github.com/example/alpha/releases",
    currentRelease: { version: "1.0.0", source: "https://example.com/alpha/latest", checkedAt: "2026-12-31" },
    architecture: { support: "both", source: "https://github.com/example/alpha/releases/tag/v1.0.0" },
    preview: { image: "https://example.com/alpha.png", source: "https://example.com/alpha", images: { zh: "https://example.com/alpha-zh.png" } },
    icon: "assets/icons/alpha.png"
  },
  {
    id: "beta",
    homepage: "https://example.com/alpha",
    github: "https://github.com/example/beta",
    download: "https://github.com/example/beta/releases",
    architecture: { support: "both", source: "https://github.com/example/beta" },
    icon: "assets/icons/beta.png",
    webIcon: "assets/web-icons/beta-0123456789ab.webp"
  }
];

function startServer(routes) {
  const server = createServer((req, res) => {
    const route = routes[req.url];
    if (route) return route(req, res);
    res.writeHead(404).end();
  });
  return new Promise(resolve => server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    resolve({ server, base: `http://127.0.0.1:${port}`, close: () => new Promise(done => { server.closeAllConnections?.(); server.close(done); }) });
  }));
}

test("collectCatalogLinks gathers official links, dedupes shared URLs, and reports invalid values", () => {
  const { links, invalid } = collectCatalogLinks([
    ...catalog,
    { id: "gamma", homepage: "not a url", github: "ftp://example.com/repo", download: 42 }
  ]);
  assert.equal(invalid.length, 3);
  assert.deepEqual(invalid.map(entry => entry.field), ["homepage", "github", "download"]);
  assert.equal(invalid[0].reason, "invalid URL");
  assert.equal(invalid[1].reason, "unsupported protocol ftp:");
  const shared = links.find(link => link.url === "https://example.com/alpha");
  assert.deepEqual(shared.apps, ["alpha", "beta"]);
  assert.deepEqual(shared.fields, ["homepage", "preview.source"]);
  assert.ok(links.some(link => link.url === "https://example.com/alpha-zh.png" && link.fields.includes("preview.images.zh")));
  assert.ok(links.some(link => link.url === "https://example.com/alpha/latest" && link.fields.includes("currentRelease.source")));
  assert.equal(new Set(links.map(link => link.url)).size, links.length);
  assert.ok(links.every(link => link.url.startsWith("http")));
});

test("checkLocalIconAssets finds missing files and rejects paths outside website/", () => {
  const dir = mkdtempSync(join(tmpdir(), "macbetter-links-"));
  try {
    mkdirSync(join(dir, "assets", "icons"), { recursive: true });
    mkdirSync(join(dir, "assets", "web-icons"), { recursive: true });
    writeFileSync(join(dir, "assets", "icons", "alpha.png"), "x");
    writeFileSync(join(dir, "assets", "icons", "beta.png"), "x");
    writeFileSync(join(dir, "assets", "web-icons", "beta-0123456789ab.webp"), "x");
    const ok = checkLocalIconAssets(catalog, dir);
    assert.equal(ok.checked, 3);
    assert.deepEqual(ok.failures, []);
    const bad = checkLocalIconAssets([
      { id: "missing", icon: "assets/icons/missing.png" },
      { id: "escape", icon: "../outside.png" }
    ], dir);
    assert.equal(bad.failures.length, 2);
    assert.match(bad.failures[0].reason, /missing/);
    assert.match(bad.failures[1].reason, /escapes/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("host scheduler spaces requests to the same host and leaves other hosts alone", async () => {
  let clock = 1_000;
  const waits = [];
  const schedule = createHostScheduler(750, {
    now: () => clock,
    sleep: async ms => { waits.push(ms); clock += ms; }
  });
  await schedule("github.com");
  await schedule("example.com");
  await schedule("github.com");
  await schedule("github.com");
  assert.deepEqual(waits, [750, 750]);
});

test("checkLink uses HEAD first, falls back to ranged GET, retries transient failures, and classifies results", async () => {
  let flaky = 0;
  const seen = [];
  const { base, close } = await startServer({
    "/ok": (req, res) => res.writeHead(200, { "content-type": "text/html" }).end("ok"),
    "/missing": (req, res) => res.writeHead(404).end(),
    "/no-head": (req, res) => { seen.push(req.method); if (req.method === "HEAD") res.writeHead(405).end(); else res.writeHead(206).end(); },
    "/forbidden": (req, res) => res.writeHead(403).end(),
    "/flaky": (req, res) => { flaky += 1; res.writeHead(flaky === 1 ? 503 : 200, flaky === 1 ? { "retry-after": "0" } : {}).end(); },
    "/slow": () => {}
  });
  try {
    const options = { ...DEFAULT_OPTIONS, hostDelayMs: 0, timeoutMs: 200, maxRetries: 1 };
    const runtime = { hostDelayMs: 0 };

    const ok = await checkLink(`${base}/ok`, options, runtime);
    assert.equal(ok.classification, "ok");
    assert.equal(ok.status, 200);
    assert.equal(ok.method, "HEAD");
    assert.equal(ok.attempts.length, 1);
    assert.ok(ok.checkedAt.endsWith("Z"));

    const missing = await checkLink(`${base}/missing`, options, runtime);
    assert.equal(missing.classification, "broken");
    assert.equal(missing.status, 404);

    const fallback = await checkLink(`${base}/no-head`, options, runtime);
    assert.equal(fallback.classification, "ok");
    assert.equal(fallback.status, 206);
    assert.equal(fallback.method, "GET");
    assert.deepEqual(fallback.attempts.map(attempt => attempt.method), ["HEAD", "GET"]);

    const forbidden = await checkLink(`${base}/forbidden`, options, runtime);
    assert.equal(forbidden.classification, "broken");
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.attempts.length, 2);

    const retried = await checkLink(`${base}/flaky`, options, runtime);
    assert.equal(retried.classification, "ok");
    assert.equal(retried.attempts.length, 2);
    assert.equal(retried.attempts[0].status, 503);

    const timeout = await checkLink(`${base}/slow`, options, runtime);
    assert.equal(timeout.classification, "timeout");
    assert.equal(timeout.status, null);
    assert.match(timeout.error, /Timed out/);
  } finally {
    await close();
  }
});

test("checkLinks runs a bounded pool and buildReport renders structured failures", async () => {
  const { base, close } = await startServer({
    "/ok": (req, res) => res.writeHead(200).end(),
    "/gone": (req, res) => res.writeHead(410).end()
  });
  try {
    const links = [
      { url: `${base}/ok`, apps: ["alpha"], fields: ["homepage"] },
      { url: `${base}/gone`, apps: ["beta", "gamma"], fields: ["github", "download"] },
      { url: `${base}/missing`, apps: ["delta"], fields: ["preview.image"] }
    ];
    const options = { ...DEFAULT_OPTIONS, hostDelayMs: 0, timeoutMs: 2_000 };
    const items = await checkLinks(links, options, { hostDelayMs: 0 });
    assert.equal(items.length, 3);
    assert.deepEqual(items.map(item => item.classification), ["ok", "broken", "broken"]);

    const report = buildReport({
      items, links, invalid: [], local: { checked: 4, failures: [] }, appsCount: 4,
      mode: "network", options, startedAt: "2026-12-19T00:00:00.000Z", finishedAt: "2026-12-19T00:00:01.000Z"
    });
    assert.equal(report.summary.checked, 3);
    assert.equal(report.summary.ok, 1);
    assert.equal(report.summary.broken, 2);
    assert.equal(report.summary.failed, 2);
    assert.equal(report.summary.durationMs, 1_000);
    assert.equal(report.failures.length, 2);
    assert.equal(report.failures[0].status, 410);
    assert.ok(report.items.every(item => item.checkedAt));

    const markdown = renderMarkdown({ ...report, failures: [{ ...report.failures[0], url: "https://example.com/a|b" }] });
    assert.match(markdown, /Links checked: 3/);
    assert.match(markdown, /a\\\|b/);
    assert.match(markdown, /broken 2/);
  } finally {
    await close();
  }
});

test("parseArgs parses CLI options and rejects invalid input", () => {
  const parsed = parseArgs(["--local-only", "--output=reports/x.json", "--timeout", "5000", "--host-delay=250", "--concurrency", "2", "--retries", "0"]);
  assert.equal(parsed.localOnly, true);
  assert.equal(parsed.output, "reports/x.json");
  assert.equal(parsed.timeoutMs, 5_000);
  assert.equal(parsed.hostDelayMs, 250);
  assert.equal(parsed.concurrency, 2);
  assert.equal(parsed.maxRetries, 0);
  assert.throws(() => parseArgs(["--unknown"]), /Unknown option/);
  assert.throws(() => parseArgs(["--timeout"]), /Missing value/);
  assert.throws(() => parseArgs(["--timeout", "abc"]), /Invalid numeric/);
  assert.throws(() => parseArgs(["--concurrency", "0"]), /at least 1/);
});
