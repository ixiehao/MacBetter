#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

export const DEFAULT_OPTIONS = {
  concurrency: 4,
  hostDelayMs: 750,
  timeoutMs: 12_000,
  maxRetries: 2,
  maxRetryAfterMs: 30_000,
  userAgent: "MacBetter-LinkCheck/1.0 (+https://ixiehao.github.io/MacBetter/)"
};

// Servers that reject or mis-handle HEAD still get one read-only ranged GET.
const HEAD_FALLBACK_STATUSES = new Set([400, 403, 405, 406, 501]);
const RETRYABLE_STATUSES = new Set([408, 429, 503]);

export function collectCatalogLinks(apps) {
  const byURL = new Map();
  const invalid = [];
  const add = (app, field, value) => {
    if (value === undefined || value === null) return;
    if (typeof value !== "string" || !value.trim()) {
      invalid.push({ app: app.id, field, value, reason: "empty or non-string URL" });
      return;
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      invalid.push({ app: app.id, field, value, reason: "invalid URL" });
      return;
    }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      invalid.push({ app: app.id, field, value, reason: `unsupported protocol ${parsed.protocol}` });
      return;
    }
    let entry = byURL.get(parsed.href);
    if (!entry) {
      entry = { url: parsed.href, apps: [], fields: [] };
      byURL.set(parsed.href, entry);
    }
    if (!entry.apps.includes(app.id)) entry.apps.push(app.id);
    if (!entry.fields.includes(field)) entry.fields.push(field);
  };

  for (const app of apps) {
    add(app, "homepage", app.homepage);
    add(app, "github", app.github);
    add(app, "download", app.download);
    add(app, "currentRelease.source", app.currentRelease?.source);
    add(app, "architecture.source", app.architecture?.source);
    add(app, "minimumMacOS.source", app.minimumMacOS?.source);
    add(app, "preview.source", app.preview?.source);
    add(app, "preview.image", app.preview?.image);
    for (const [language, source] of Object.entries(app.preview?.images ?? {})) {
      add(app, `preview.images.${language}`, source);
    }
  }
  return { links: [...byURL.values()], invalid };
}

export function checkLocalIconAssets(apps, websiteDir) {
  const root = resolve(websiteDir);
  const failures = [];
  let checked = 0;
  for (const app of apps) {
    for (const field of ["icon", "webIcon"]) {
      const value = app[field];
      if (!value) continue;
      checked += 1;
      const path = resolve(root, value.replace(/^\/+/, ""));
      if (!path.startsWith(root + sep)) {
        failures.push({ app: app.id, field, value, reason: "path escapes website directory" });
      } else if (!existsSync(path) || !statSync(path).isFile()) {
        failures.push({ app: app.id, field, value, reason: "missing local asset" });
      }
    }
  }
  return { checked, failures };
}

export function createHostScheduler(delayMs, { now = Date.now, sleep = delay } = {}) {
  const nextAllowed = new Map();
  return async host => {
    const current = now();
    const scheduled = Math.max(current, nextAllowed.get(host) ?? 0);
    nextAllowed.set(host, scheduled + delayMs);
    if (scheduled > current) await sleep(scheduled - current);
  };
}

function retryAfterMs(value) {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

async function requestOnce(url, method, { timeoutMs, userAgent }, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
  const startedAt = Date.now();
  const headers = {
    "user-agent": userAgent,
    accept: "text/html,application/xhtml+xml,application/json,image/*,*/*;q=0.8"
  };
  if (method === "GET") headers.range = "bytes=0-0";
  try {
    const response = await fetchImpl(url, { method, redirect: "follow", signal: controller.signal, headers });
    const attempt = {
      method,
      status: response.status,
      finalUrl: response.url || url,
      durationMs: Date.now() - startedAt
    };
    const wait = retryAfterMs(response.headers.get("retry-after"));
    if (wait !== null) attempt.retryAfterMs = wait;
    try { await response.body?.cancel(); } catch {}
    return attempt;
  } catch (error) {
    const reason = controller.signal.aborted
      ? `Timed out after ${timeoutMs} ms`
      : String(error?.cause?.code || error?.code || error?.message || "network error");
    return { method, error: reason, durationMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
  }
}

export async function checkLink(url, options = {}, runtime = {}) {
  const settings = { ...DEFAULT_OPTIONS, ...options };
  const fetchImpl = runtime.fetchImpl ?? globalThis.fetch;
  const sleep = runtime.sleep ?? delay;
  const waitForHost = runtime.waitForHost ?? (async () => {});
  const host = new URL(url).host;
  const attempts = [];
  let method = "HEAD";
  let retries = 0;

  while (true) {
    await waitForHost(host);
    const attempt = await requestOnce(url, method, settings, fetchImpl);
    attempts.push(attempt);

    if (!attempt.error) {
      if (method === "HEAD" && HEAD_FALLBACK_STATUSES.has(attempt.status)) {
        method = "GET";
        continue;
      }
      if (RETRYABLE_STATUSES.has(attempt.status) && retries < settings.maxRetries) {
        retries += 1;
        const pause = Math.min(attempt.retryAfterMs ?? settings.hostDelayMs, settings.maxRetryAfterMs);
        if (pause > 0) await sleep(pause);
        continue;
      }
    }
    break;
  }

  const last = attempts.at(-1);
  let classification;
  if (last.error) {
    classification = /^Timed out/i.test(last.error) ? "timeout" : "error";
  } else if (last.status >= 200 && last.status < 400) {
    classification = "ok";
  } else if (last.status === 429 || last.status === 408) {
    classification = "rate-limited";
  } else if (last.status >= 500) {
    classification = "server-error";
  } else {
    classification = "broken";
  }

  const checkedAt = new Date(runtime.now?.() ?? Date.now()).toISOString();
  return {
    classification,
    status: last.error ? null : last.status,
    finalUrl: last.finalUrl ?? null,
    method: last.method,
    attempts,
    error: last.error ?? null,
    checkedAt
  };
}

export async function checkLinks(links, options = {}, runtime = {}) {
  const settings = { ...DEFAULT_OPTIONS, ...options };
  const waitForHost = runtime.waitForHost ?? createHostScheduler(settings.hostDelayMs, runtime);
  const items = new Array(links.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < links.length) {
      const index = cursor;
      cursor += 1;
      const link = links[index];
      const result = await checkLink(link.url, settings, { ...runtime, waitForHost });
      items[index] = { ...link, ...result };
    }
  };
  const workers = Math.max(1, Math.min(settings.concurrency, links.length || 1));
  await Promise.all(Array.from({ length: workers }, worker));
  return items;
}

export function buildReport({ items, links, invalid, local, appsCount, mode, options, startedAt, finishedAt }) {
  const count = classification => items.filter(item => item.classification === classification).length;
  const broken = count("broken");
  const serverErrors = count("server-error");
  const rateLimited = count("rate-limited");
  const timeouts = count("timeout");
  const errors = count("error");
  const ok = count("ok");
  return {
    schemaVersion: 1,
    tool: "scripts/check-links.mjs",
    mode,
    generatedAt: finishedAt,
    source: "website/data/apps.json",
    options: {
      concurrency: options.concurrency,
      hostDelayMs: options.hostDelayMs,
      timeoutMs: options.timeoutMs,
      maxRetries: options.maxRetries,
      userAgent: options.userAgent
    },
    summary: {
      apps: appsCount,
      links: links.length,
      checked: items.length,
      ok,
      failed: broken + serverErrors + rateLimited + timeouts + errors,
      broken,
      serverErrors,
      rateLimited,
      timeouts,
      errors,
      invalidLinks: invalid.length,
      localAssetsChecked: local.checked,
      localAssetFailures: local.failures.length,
      durationMs: Date.parse(finishedAt) - Date.parse(startedAt)
    },
    failures: items.filter(item => item.classification !== "ok"),
    items,
    invalidLinks: invalid,
    localAssets: local
  };
}

export function renderMarkdown(report, { maxRows = 50 } = {}) {
  const { summary } = report;
  const lines = [
    "# MacBetter link check",
    "",
    `- Mode: \`${report.mode}\``,
    `- Generated at: ${report.generatedAt}`,
    `- Source: \`${report.source}\` (${summary.apps} apps, ${summary.links} unique links)`,
    `- Links checked: ${summary.checked} · passed ${summary.ok} · failed ${summary.failed}`,
    `- Failures: broken ${summary.broken}, server errors ${summary.serverErrors}, rate limited ${summary.rateLimited}, timeouts ${summary.timeouts}, network errors ${summary.errors}`,
    `- Invalid URLs: ${summary.invalidLinks} · local icon assets: ${summary.localAssetsChecked} checked, ${summary.localAssetFailures} missing`
  ];
  const rows = report.failures.slice(0, maxRows);
  if (rows.length) {
    lines.push("", "| Status | Kind | URL | Apps | Fields | Detail |", "| --- | --- | --- | --- | --- | --- |");
    const cell = value => String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
    for (const item of rows) {
      lines.push(`| ${item.status ?? "—"} | ${item.classification} | ${cell(item.url)} | ${cell(item.apps.join(", "))} | ${cell(item.fields.join(", "))} | ${cell(item.error ?? "")} |`);
    }
    if (report.failures.length > rows.length) lines.push("", `…and ${report.failures.length - rows.length} more in the JSON report.`);
  }
  if (report.invalidLinks.length) {
    lines.push("", "## Invalid URLs", "");
    for (const entry of report.invalidLinks.slice(0, maxRows)) {
      lines.push(`- \`${entry.app}\` \`${entry.field}\`: ${entry.reason}`);
    }
  }
  if (report.localAssets.failures.length) {
    lines.push("", "## Missing local icon assets", "");
    for (const entry of report.localAssets.failures.slice(0, maxRows)) {
      lines.push(`- \`${entry.app}\` \`${entry.field}\` \`${entry.value}\`: ${entry.reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function parseArgs(argv) {
  const options = { localOnly: false, output: null, markdown: null, help: false, ...DEFAULT_OPTIONS };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const [flag, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, null];
    const next = () => {
      if (inline !== null) return inline;
      index += 1;
      if (index >= argv.length) throw new Error(`Missing value for ${flag}`);
      return argv[index];
    };
    switch (flag) {
      case "--local-only": options.localOnly = true; break;
      case "--output": options.output = next(); break;
      case "--markdown": options.markdown = next(); break;
      case "--timeout": options.timeoutMs = Number(next()); break;
      case "--host-delay": options.hostDelayMs = Number(next()); break;
      case "--concurrency": options.concurrency = Number(next()); break;
      case "--retries": options.maxRetries = Number(next()); break;
      case "--help": case "-h": options.help = true; break;
      default: throw new Error(`Unknown option: ${arg}`);
    }
  }
  for (const key of ["timeoutMs", "hostDelayMs", "concurrency", "maxRetries"]) {
    if (!Number.isFinite(options[key]) || options[key] < 0) throw new Error(`Invalid numeric value for ${key}`);
  }
  if (options.concurrency < 1) throw new Error("concurrency must be at least 1");
  return options;
}

const USAGE = `Usage: node scripts/check-links.mjs [options]

Checks official links in website/data/apps.json with rate-limited, read-only HEAD
requests (ranged GET fallback) and verifies local icon assets exist.

Options:
  --local-only           Skip network requests; verify URL syntax and local icons only
  --output <path>        JSON report path (default: reports/link-check.json in network mode)
  --markdown <path>      Also write a Markdown summary
  --timeout <ms>         Per-request timeout (default: ${DEFAULT_OPTIONS.timeoutMs})
  --host-delay <ms>      Minimum gap between requests to the same host (default: ${DEFAULT_OPTIONS.hostDelayMs})
  --concurrency <count>  Global parallel workers (default: ${DEFAULT_OPTIONS.concurrency})
  --retries <count>      Retries for 408/429/503 responses (default: ${DEFAULT_OPTIONS.maxRetries})
  --help                 Show this help
`;

function writeFile(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const website = resolve(root, "website");
  const apps = JSON.parse(readFileSync(resolve(website, "data/apps.json"), "utf8"));
  if (!Array.isArray(apps) || new Set(apps.map(app => app.id)).size !== apps.length) {
    throw new Error("website/data/apps.json must be an array with unique app ids");
  }

  const { links, invalid } = collectCatalogLinks(apps);
  const local = checkLocalIconAssets(apps, website);
  const mode = options.localOnly ? "local" : "network";
  const startedAt = new Date().toISOString();
  const items = options.localOnly ? [] : await checkLinks(links, options, { now: Date.now });
  const finishedAt = new Date().toISOString();
  const report = buildReport({ items, links, invalid, local, appsCount: apps.length, mode, options, startedAt, finishedAt });

  const outputPath = options.output
    ? resolve(process.cwd(), options.output)
    : options.localOnly ? null : resolve(root, "reports/link-check.json");
  if (outputPath) writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`);
  if (options.markdown) writeFile(resolve(process.cwd(), options.markdown), renderMarkdown(report));

  const { summary } = report;
  const failures = report.failures.length + invalid.length + local.failures.length;
  if (options.localOnly) {
    console.log(`${summary.apps} apps, ${summary.links} unique links, ${summary.localAssetsChecked} local icon assets checked.`);
    for (const entry of invalid) console.log(`[invalid] ${entry.app} ${entry.field}: ${entry.reason}`);
    for (const entry of local.failures) console.log(`[local] ${entry.app} ${entry.field} ${entry.value}: ${entry.reason}`);
    console.log(failures ? `${failures} local problem(s) found.` : "All local links and icon assets are valid.");
  } else {
    console.log(`${summary.checked} links checked in ${(summary.durationMs / 1000).toFixed(1)}s: ${summary.ok} ok, ${summary.failed} failed ` +
      `(broken ${summary.broken}, server errors ${summary.serverErrors}, rate limited ${summary.rateLimited}, timeouts ${summary.timeouts}, network errors ${summary.errors}).`);
    for (const item of report.failures.slice(0, 100)) {
      console.log(`[${item.status ?? item.classification}] ${item.url} (${item.apps.join(", ")}; ${item.fields.join(", ")})${item.error ? ` — ${item.error}` : ""}`);
    }
    for (const entry of invalid) console.log(`[invalid] ${entry.app} ${entry.field}: ${entry.reason}`);
    for (const entry of local.failures) console.log(`[local] ${entry.app} ${entry.field} ${entry.value}: ${entry.reason}`);
    console.log(`Report written to ${outputPath}`);
  }
  return failures ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`Link check failed: ${error.message}`);
    process.exitCode = 1;
  }
}
