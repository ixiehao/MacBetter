import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { collectReleaseEvidence, createReleaseRuntime, discoverRelease, OFFICIAL_PAGES } from "./release-sources.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const catalogPath = resolve(root, "website/data/apps.json");
const defaultReport = resolve(root, "reports/catalog-releases.json");
const identityPath = resolve(root, "reports/catalog-release-identities.json");
const chipSupport = new Set(["both", "intel", "apple-silicon", "intel-legacy", "rosetta", "browser"]);
const languages = ["zh", "en", "ja"];
const versionNumber = /^\d+(?:\.\d+){0,2}$/;
const nonempty = value => typeof value === "string" && value.trim().length > 0 && !/[\r\n]/.test(value);
const https = value => {
  if (typeof value !== "string" || !URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
};
const day = value => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};
export const fingerprint = app => createHash("sha256").update(JSON.stringify(app)).digest("hex");
const releaseKey = ({ version, source, checkedAt, identity }) => fingerprint([version, source, checkedAt, identity ?? null]);

function checkCatalog(apps) {
  if (!Array.isArray(apps) || !apps.length || new Set(apps.map(a => a.id)).size !== apps.length) {
    throw new Error("Invalid catalog or duplicate application IDs");
  }
  for (const app of apps) {
    if (!nonempty(app.id) || !nonempty(app.currentRelease?.version) ||
        !https(app.currentRelease?.source) || !day(app.currentRelease?.checkedAt)) {
      throw new Error(`Invalid currentRelease for ${app.id}`);
    }
  }
}

function releaseChanged(app, candidate) {
  if (candidate.version !== app.currentRelease.version) return true;
  // A build revision can reuse its marketed version, for example Orkas' date tags.
  if (candidate.channel === "github" && app.currentRelease.source.includes("/releases/tag/")) {
    const tag = source => decodeURIComponent(new URL(source).pathname.split("/releases/tag/")[1]);
    return candidate.tag !== tag(app.currentRelease.source);
  }
  return false;
}

function assetKey(asset) {
  return JSON.stringify([asset.name, asset.url]);
}

export function releaseIdentity(candidate) {
  const assets = new Map((candidate.assets ?? []).map(asset => [assetKey(asset), {
    name: asset.name, url: asset.url, size: asset.size ?? null,
    id: asset.id ?? null, digest: asset.digest ?? null, updatedAt: asset.updatedAt ?? null
  }]));
  return {
    version: candidate.version, source: candidate.source, channel: candidate.channel ?? null,
    tag: candidate.tag ?? null, releaseId: candidate.releaseId ?? null, publishedAt: candidate.publishedAt ?? null,
    assets: [...assets].sort(([a], [b]) => a.localeCompare(b)).map(([, asset]) => asset)
  };
}

// Old scan reports have no digest/asset ID. Compare the known fields first, then
// retain richer metadata from successful observations without requiring a download.
function identityChanged(previous, observed) {
  const differs = (a, b, keys) => keys.some(key => a[key] != null && b[key] != null && a[key] !== b[key]);
  if (differs(previous, observed, ["version", "source", "channel", "tag", "releaseId", "publishedAt"])) return true;
  const oldAssets = new Map(previous.assets.map(asset => [assetKey(asset), asset]));
  return oldAssets.size !== observed.assets.length || observed.assets.some(asset =>
    !oldAssets.has(assetKey(asset)) || differs(oldAssets.get(assetKey(asset)), asset, ["size", "id", "digest", "updatedAt"]));
}

function enrichIdentity(previous, observed) {
  if (!previous) return observed;
  const mergeKnown = (a, b) => Object.fromEntries(Object.entries(b).map(([key, value]) => [key, value ?? a[key]]));
  const oldAssets = new Map(previous.assets.map(asset => [assetKey(asset), asset]));
  return { ...mergeKnown(previous, observed), assets: observed.assets.map(asset => mergeKnown(oldAssets.get(assetKey(asset)) ?? {}, asset)) };
}

export function seedIdentities(report) {
  return Object.fromEntries((report?.results ?? []).filter(row => row.status === "unchanged" && row.candidate)
    .map(row => {
      const identity = row.verifiedIdentity ?? releaseIdentity(row.candidate);
      // The first scan confirmed the extension ID through update metadata, but
      // its display URL had a typo. Normalize it to the already verified catalog URL.
      if (row.id === "screenity" && row.current.source === OFFICIAL_PAGES.screenity &&
          identity.source.endsWith("/kbbdabhdfibnancpjfhlafgdilcnji")) {
        return [row.id, { releaseKey: releaseKey(row.current), identity: { ...identity, source: row.current.source } }];
      }
      return [row.id, { releaseKey: releaseKey(row.current), identity }];
    }));
}

export async function scanCatalog(apps, runtime, { concurrency = 4, now = () => new Date(), identities = {} } = {}) {
  checkCatalog(apps);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 8) throw new Error("Invalid concurrency");
  const results = new Array(apps.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const index = cursor++;
      if (index >= apps.length) return;
      const app = apps[index];
      const base = { id: app.id, name: app.name, baselineHash: fingerprint(app), current: app.currentRelease,
        architecture: app.architecture, minimumMacOS: app.minimumMacOS };
      try {
        const candidate = await discoverRelease(app, runtime);
        if (!nonempty(candidate.version) || !https(candidate.source)) throw new Error("Invalid release observation");
        const observed = releaseIdentity(candidate);
        const cached = identities[app.id];
        const previous = cached?.releaseKey === releaseKey(app.currentRelease) ? cached.identity : app.currentRelease.identity;
        const changed = releaseChanged(app, candidate) || Boolean(previous && identityChanged(previous, observed));
        if (changed) await collectReleaseEvidence(app, candidate, runtime);
        const status = changed ? "changed" : candidate.distributionReview ? "review" : "unchanged";
        results[index] = { ...base, status, candidate,
          ...(status === "unchanged" ? { verifiedIdentity: enrichIdentity(previous, observed) } : {}) };
      } catch (error) {
        // An API failure is not an unchanged release, and must never overwrite the catalog.
        results[index] = { ...base, status: "unavailable", error: String(error.message ?? error).slice(0, 400) };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, apps.length) }, worker));
  const summary = { total: results.length, unchanged: 0, changed: 0, review: 0, unavailable: 0 };
  for (const result of results) summary[result.status]++;
  return { schemaVersion: 1, checkedAt: now().toISOString(), summary, results };
}

export function reportMarkdown(report) {
  const { summary } = report;
  const escape = value => String(value ?? "").replace(/[\r\n]+/g, " ").replaceAll("|", "\\|");
  const lines = ["# MacBetter 官方软件发行巡检", "", `查询时间：${report.checkedAt}（UTC）`,
    "", `共 ${summary.total} 项；版本未变 ${summary.unchanged} 项；发现变化 ${summary.changed} 项；渠道待复核 ${summary.review} 项；查询失败 ${summary.unavailable} 项。`,
    "", "版本查询结果是待核验候选；最低系统与芯片必须按当前发行包或该版本的官方要求重新确认。安装包名只提供线索。",
    "", "| 软件 | 已核实版本 | 查询结果 | 候选版本 | 官方来源 |", "| --- | --- | --- | --- | --- |"];
  for (const row of report.results) {
    const source = row.candidate?.source;
    lines.push(`| ${escape(row.name)} | ${escape(row.current.version)} | ${row.status} | ${escape(row.candidate?.version ?? row.error ?? "")} | ${source ? `[上游](${source})` : "—"} |`);
  }
  lines.push("", "变更条目的发行资产、README/发行说明片段和原始兼容性记录见同目录 JSON。");
  return lines.join("\n") + "\n";
}

function verifyReviewedMinimum(requirement) {
  if (!requirement || !https(requirement.source)) return false;
  if (requirement.version) {
    return typeof requirement.version === "string" && versionNumber.test(requirement.version) && requirement.kind === undefined &&
      (requirement.intelVersion === undefined || (typeof requirement.intelVersion === "string" && versionNumber.test(requirement.intelVersion)));
  }
  return ["variable", "browser"].includes(requirement.kind) && requirement.intelVersion === undefined;
}

/**
 * Apply evidence-backed reviews, not raw release discovery. The reviewer may be
 * a scheduled maintenance agent. The current version and its compatibility
 * facts are accepted together, with a per-entry compare-and-swap precondition.
 */
export function applyReviews(apps, report, reviews) {
  checkCatalog(apps);
  if (report.schemaVersion !== 1 || !Array.isArray(report.results) || !Array.isArray(reviews.changes)) {
    throw new Error("Invalid release scan or review format");
  }
  const byId = new Map(apps.map(app => [app.id, app]));
  const scanned = new Map(report.results.map(row => [row.id, row]));
  const changed = new Map();
  for (const review of reviews.changes) {
    const app = byId.get(review.id), row = scanned.get(review.id);
    if (!app || !row || changed.has(review.id) || review.baselineHash !== row.baselineHash ||
        review.baselineHash !== fingerprint(app)) throw new Error(`Missing or stale review baseline for ${review.id}`);
    if (!["changed", "review", "unavailable"].includes(row.status)) throw new Error(`No pending release review for ${review.id}`);
    if (!nonempty(review.version) || !https(review.source) || !day(review.checkedAt) ||
        review.checkedAt < app.currentRelease.checkedAt) throw new Error(`Invalid or older release evidence for ${review.id}`);
    if (row.candidate && !row.candidate.distributionReview && review.version !== row.candidate.version) {
      throw new Error(`Review version does not match observed official candidate for ${review.id}`);
    }
    if (row.candidate && !row.candidate.distributionReview && review.source !== row.candidate.source) {
      throw new Error(`Review source does not match observed official candidate for ${review.id}`);
    }
    if ((!row.candidate || row.candidate.distributionReview) && !nonempty(review.distributionEvidence)) {
      throw new Error(`Independent official distribution evidence required for ${review.id}`);
    }
    if (!chipSupport.has(review.architecture?.support) || !https(review.architecture?.source) ||
        !verifyReviewedMinimum(review.minimumMacOS)) throw new Error(`Compatibility evidence incomplete for ${review.id}`);
    if (!["version", "architecture", "minimumMacOS"].every(field => nonempty(review.evidence?.[field])) ||
        !languages.every(language => nonempty(review.compatibility?.[language]))) {
      throw new Error(`Missing verification notes or localized compatibility for ${review.id}`);
    }
    changed.set(review.id, {
      ...app, currentRelease: {
        version: review.version, source: review.source, checkedAt: review.checkedAt,
        compatibility: Object.fromEntries(languages.map(language => [language, review.compatibility[language]])),
        ...(row.candidate && !row.candidate.distributionReview && row.candidate.channel
          ? { identity: releaseIdentity(row.candidate) } : {})
      },
      architecture: { support: review.architecture.support, source: review.architecture.source },
      minimumMacOS: review.minimumMacOS.version
        ? { version: review.minimumMacOS.version, ...(review.minimumMacOS.intelVersion ? { intelVersion: review.minimumMacOS.intelVersion } : {}), source: review.minimumMacOS.source }
        : { kind: review.minimumMacOS.kind, source: review.minimumMacOS.source },
      compatibility: review.compatibility.zh
    });
  }
  return apps.map(app => changed.get(app.id) ?? app);
}

// Keep the repository's existing JSON layout and unrelated records intact.
export function updateCatalogText(original, updatedApps) {
  const before = JSON.parse(original);
  const changed = new Map(updatedApps.filter((app, index) => JSON.stringify(app) !== JSON.stringify(before[index]))
    .map(app => [app.id, app]));
  if (!changed.size) return original;
  let replacements = 0;
  const parts = original.replace(/^  \{\n    "id": "([^"]+)".*?^  \}(?=,?\n)/gms, (block, id) => {
    const app = changed.get(id);
    if (!app) return block;
    for (const field of ["currentRelease", "architecture", "minimumMacOS", "compatibility"]) {
      const pattern = new RegExp(`(^    "${field}": )([\\s\\S]*?)(?=,\\n    "|\\n  \\})`, "m");
      if (!pattern.test(block)) throw new Error(`Cannot locate ${id}.${field} in source catalog`);
      block = block.replace(pattern, (_, prefix) => prefix + JSON.stringify(app[field]));
    }
    replacements++;
    return block;
  });
  if (replacements !== changed.size || JSON.stringify(JSON.parse(parts)) !== JSON.stringify(updatedApps)) {
    throw new Error("Catalog edit verification failed; no changes written");
  }
  return parts;
}

function atomicWrite(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, content, { flag: "wx" });
    renameSync(temp, path);
  } finally {
    if (existsSync(temp)) rmSync(temp);
  }
}

export function withLock(path, operation) {
  mkdirSync(dirname(path), { recursive: true });
  try { mkdirSync(path); } catch (error) {
    if (error.code === "EEXIST") throw new Error(`Release maintenance is already using ${path}`);
    throw error;
  }
  return Promise.resolve().then(operation).finally(() => rmdirSync(path));
}

function optionsFrom(argv) {
  const options = { output: defaultReport, markdown: null, ids: null, apply: null, help: false, sync: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") { options.help = true; continue; }
    if (arg === "--sync") { options.sync = true; continue; }
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`);
    if (arg === "--ids") options.ids = new Set(value.split(","));
    else if (arg === "--output") options.output = resolve(value);
    else if (arg === "--markdown") options.markdown = resolve(value);
    else if (arg === "--apply") options.apply = resolve(value);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (options.apply && options.ids) throw new Error("--ids is only for discovery");
  if (options.sync && !options.apply) throw new Error("--sync requires --apply");
  options.markdown ??= options.output.replace(/\.json$/i, "") + ".md";
  if (options.output === options.markdown || [options.output, options.markdown].some(path => [catalogPath, identityPath].includes(path))) throw new Error("Report paths must be distinct from catalog and identity cache");
  return options;
}

async function main(argv) {
  const options = optionsFrom(argv);
  if (options.help) {
    console.log("npm run check:releases [-- --ids iina,ezntfs] [-- --output reports/scan.json]\n" +
      "To apply verified reviews: node scripts/check-catalog-releases.mjs --apply reports/catalog-release-review.json [--output reports/catalog-releases.json]\n" +
      "Review format and compatibility evidence: docs/CATALOG-RELEASES.md. Discovery itself never edits the catalog.");
    return 0;
  }
  const existing = readFileSync(catalogPath, "utf8");
  const apps = JSON.parse(existing);
  checkCatalog(apps);
  if (options.apply) return withLock(resolve(root, "reports/catalog-release-maintenance.lock"), async () => {
    const report = JSON.parse(readFileSync(options.output, "utf8"));
    const reviews = JSON.parse(readFileSync(options.apply, "utf8"));
    const updated = applyReviews(apps, report, reviews);
    const text = updateCatalogText(existing, updated);
    if (readFileSync(catalogPath, "utf8") !== existing) throw new Error("Catalog changed during review; retry against the latest file");
    if (text === existing) {
      console.log("No catalog changes; generation and validation skipped.");
      return 0;
    }
    atomicWrite(catalogPath, text);
    console.log(`${reviews.changes.length} reviewed records accepted.`);
    if (options.sync) {
      for (const script of ["build:search", "check"]) {
        const result = spawnSync("npm", ["run", script], { cwd: root, stdio: "inherit" });
        if (result.status !== 0) throw new Error(`Catalog saved, but npm run ${script} failed; retry that step directly.`);
      }
    } else {
      console.log("Run npm run build:search and npm run check to synchronize and validate both catalogs.");
    }
    return 0;
  });
  const selected = options.ids ? apps.filter(app => options.ids.has(app.id)) : apps;
  if (options.ids && selected.length !== options.ids.size) throw new Error("Unknown catalog ID requested");
  return withLock(resolve(root, "reports/catalog-release-maintenance.lock"), async () => {
    const identities = existsSync(identityPath) ? JSON.parse(readFileSync(identityPath, "utf8"))
      : seedIdentities(existsSync(defaultReport) ? JSON.parse(readFileSync(defaultReport, "utf8")) : null);
    const report = await scanCatalog(selected, createReleaseRuntime(), { identities });
    for (const row of report.results) {
      if (row.verifiedIdentity) identities[row.id] = { releaseKey: releaseKey(row.current), identity: row.verifiedIdentity };
    }
    atomicWrite(identityPath, JSON.stringify(identities, null, 2) + "\n");
    atomicWrite(options.output, JSON.stringify(report, null, 2) + "\n");
    atomicWrite(options.markdown, reportMarkdown(report));
    console.log(JSON.stringify(report.summary));
    console.log(`Release reports: ${options.output}, ${options.markdown}`);
    return report.summary.unavailable ? 1 : 0;
  });
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
