import assert from "node:assert/strict";
import test from "node:test";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHTML } from "linkedom";
import { applyReviews, fingerprint, scanCatalog, seedIdentities, updateCatalogText, withLock } from "../check-catalog-releases.mjs";
import { createReleaseRuntime, discoverRelease, githubCandidate, githubVersion, parseOfficialPage, parseScreenityUpdate, repositoryFor } from "../release-sources.mjs";
import { desktopCatalog } from "../desktop-catalog.mjs";
import { renderStaticCatalog } from "../catalog-content.mjs";

function app(id = "example", version = "1.0.0", repository = `owner/${id}`) {
  const source = `https://github.com/${repository}/releases/tag/v${version}`;
  return {
    id, name: id, github: `https://github.com/${repository}`,
    currentRelease: { version, source, checkedAt: "2026-12-31" },
    architecture: { support: "both", source }, minimumMacOS: { version: "12", source },
    compatibility: "旧版本的系统要求"
  };
}

function release(repository, tag, extra = {}) {
  const html_url = `https://github.com/${repository}/releases/tag/${tag}`;
  return { tag_name: tag, html_url, draft: false, prerelease: false, name: tag, published_at: "2027-01-02T01:00:00Z",
    assets: [{ name: "example-macos-arm64.dmg", browser_download_url: `${html_url.replace("/tag/", "/download/")}/example-macos-arm64.dmg`, size: 1000 }],
    body: "Requires macOS 14 or later. Apple Silicon installer.", ...extra };
}

test("official version normalization preserves release channels and package versions", () => {
  assert.equal(githubVersion("audacity", release("x/y", "Audacity-4.0.2")), "4.0.2");
  assert.equal(githubVersion("cyberduck", release("x/y", "release-9-7-0")), "9.7.0");
  assert.equal(githubVersion("aerospace", release("x/y", "v0.23.0-Beta")), "0.23.0-Beta");
  assert.equal(githubVersion("logseq", release("x/y", "2.0.4", { name: "Desktop APP 2.0.4 (Beta Testing)" })), "2.0.4 Beta");
  assert.equal(githubVersion("orkas", release("x/y", "v2026.12.25", {
    assets: [{ name: "Orkas-3.5.1-arm64.dmg" }, { name: "Orkas-3.5.1.dmg" }]
  })), "3.5.1");
  assert.throws(() => githubVersion("orkas", release("x/y", "v2026.12.25", {
    assets: [{ name: "Orkas-3.5.1-arm64.dmg" }, { name: "Orkas-3.5.0.dmg" }]
  })), /disagree/);
  assert.throws(() => githubCandidate(app(), release("other/project", "v2.0.0"), "owner/example"), /differs/);
  assert.equal(repositoryFor({ ...app("helium"), currentRelease: {
    version: "0.23.4.1", source: "https://github.com/imputnet/helium-macos/releases/tag/0.23.4.1", checkedAt: "2026-12-31"
  } }), "imputnet/helium-macos");
});

test("official non-GitHub channels extract the actual stable product version", async () => {
  assert.equal(parseOfficialPage("firefox", '{"LATEST_FIREFOX_VERSION":"162.0.2","FIREFOX_NIGHTLY":"164.0a1"}').version, "162.0.2");
  assert.equal(parseOfficialPage("thunderbird", '{"LATEST_THUNDERBIRD_VERSION":"162.0"}').version, "162.0");
  assert.equal(parseOfficialPage("libreoffice", '<a href="https://download.documentfoundation.org/libreoffice/stable/26.8.4/mac/aarch64/LibreOffice_26.8.4_MacOS_aarch64.dmg">Mac</a><a href="https://download.documentfoundation.org/libreoffice/stable/26.2.7/mac/x86_64/LibreOffice_26.2.7_MacOS_x86-64.dmg">Old</a>').version, "26.8.4");
  assert.equal(parseOfficialPage("imageoptim", '<p class=download-info> Version 1.9.3 <br>macOS 11+</p>').version, "1.9.3");
  assert.equal(parseOfficialPage("krita", "<h1>Download Krita 5.3.5</h1>").version, "5.3.5");
  assert.equal(parseOfficialPage("vlc", '<span id="downloadVersion">3.0.24</span>').version, "3.0.24");
  assert.equal(parseOfficialPage("cog", '<a href="https://cogcdn.cog.losno.co/Cog.zip">Download v4098 for Mac</a>').version, "4098");
  assert.throws(() => parseOfficialPage("krita", "<h1>Download</h1>"), /No unambiguous/);
  const xml = '<gupdate><app appid="kbbdabhdfibnancpjfhlkhafgdilcnji" status="ok"><updatecheck status="ok" version="4.8.4"/></app></gupdate>';
  assert.equal(parseScreenityUpdate(xml, "https://clients2.google.com/service/update2/crx").version, "4.8.4");
  assert.throws(() => parseScreenityUpdate(xml.replace("kbbdabhdfibnancpjfhlkhafgdilcnji", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), "https://clients2.google.com/service/update2/crx"), /did not confirm/);
  const blender = await discoverRelease(app("blender"), {
    page: async url => url.endsWith("/release/")
      ? '<a href="Blender5.3/">5.3</a><a href="Blender5.4/">5.4</a><a href="BlenderBenchmark2.0/">benchmark</a>'
      : url.endsWith("/Blender5.4/") ? 'Empty directory' : '<a href="blender-5.3.1-macos-arm64.dmg">Mac</a>'
  });
  assert.equal(blender.version, "5.3.1");
  const screenity = await discoverRelease(app("screenity"), {
    page: async url => {
      if (url.includes("versionhistory.googleapis.com")) return '{"versions":[{"version":"160.0.8195.45"}]}';
      assert.match(url, /response=updatecheck/);
      assert.match(url, /prodversion=160\.0\.8195\.45/);
      return xml;
    }
  });
  assert.equal(screenity.version, "4.8.4");
  assert.equal(screenity.distributionReview, undefined);
  assert.match(screenity.source, /kbbdabhdfibnancpjfhlkhafgdilcnji$/);
});

test("a renamed repository is accepted only when the original official API confirms its canonical name", async () => {
  const calls = [];
  const runtime = { github: async endpoint => {
    calls.push(endpoint);
    if (endpoint.endsWith("/releases/latest")) return release("owner/renamed", "v1.0.0");
    return { full_name: "owner/renamed", html_url: "https://github.com/owner/renamed" };
  } };
  const candidate = await discoverRelease(app(), runtime);
  assert.equal(candidate.source, "https://github.com/owner/renamed/releases/tag/v1.0.0");
  assert.deepEqual(calls, ["repos/owner/example/releases/latest", "repos/owner/example"]);
  await assert.rejects(discoverRelease(app(), { github: async endpoint =>
    endpoint.endsWith("/releases/latest") ? release("other/project", "v1.0.0")
      : { full_name: "owner/example", html_url: "https://github.com/owner/example" }
  }), /differs/);
});

test("scan chooses Mac releases, captures evidence, reports failures and never claims a filename proves support", async () => {
  const apps = [app("example"), app("netnewswire", "7.4.0", "Ranchero-Software/NetNewsWire"), app("unavailable"), app("unchanged")];
  const runtime = {
    github: async endpoint => {
      if (endpoint.includes("unavailable")) throw new Error("HTTP 403");
      if (endpoint.includes("/readme?")) return {
        html_url: "https://github.com/owner/example/blob/v2.0.0/README.md",
        content: Buffer.from("Requirements: macOS 14 or later.").toString("base64")
      };
      if (endpoint.includes("NetNewsWire")) return [
        release("Ranchero-Software/NetNewsWire", "iOS-8.0.0"),
        release("Ranchero-Software/NetNewsWire", "mac-7.4.1")
      ];
      if (endpoint.includes("unchanged")) return release("owner/unchanged", "v1.0.0");
      return release("owner/example", "v2.0.0");
    }
  };
  const before = JSON.stringify(apps);
  const report = await scanCatalog(apps, runtime);
  assert.deepEqual(report.summary, { total: 4, unchanged: 1, changed: 2, review: 0, unavailable: 1 });
  assert.equal(JSON.stringify(apps), before);
  assert.equal(report.results[1].candidate.version, "7.4.1");
  assert.equal(report.results[0].candidate.architecture, undefined);
  assert.equal(report.results[0].candidate.minimumMacOS, undefined);
  assert.equal(report.results[0].candidate.assets[0].name, "example-macos-arm64.dmg");
  assert.ok(report.results[0].candidate.evidence.some(e => e.lines.some(line => line.includes("macOS 14"))));
  assert.equal(report.results[2].status, "unavailable");
});

test("release requests retry bounded transient failures and stop on rate limits", async () => {
  let calls = 0;
  const waits = [];
  const runtime = createReleaseRuntime({
    hostDelay: 0, wait: async ms => waits.push(ms),
    command: async () => {
      calls++;
      if (calls === 1) throw Object.assign(new Error("request failed"), { stderr: "Get https://api.github.com: EOF" });
      return { stdout: '{"tag_name":"v2.0.0"}' };
    }
  });
  assert.equal((await runtime.github("repos/owner/example/releases/latest")).tag_name, "v2.0.0");
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1500]);
  let blockedCalls = 0;
  const blocked = createReleaseRuntime({
    hostDelay: 0, wait: async () => {},
    command: async () => { blockedCalls++; throw Object.assign(new Error("blocked"), { stderr: "HTTP 429 API rate limit" }); }
  });
  await assert.rejects(blocked.github("repos/owner/example/releases/latest"), /throttled/);
  await assert.rejects(blocked.github("repos/owner/another/releases/latest"), /throttled/);
  assert.equal(blockedCalls, 1);
});

test("same-version replacements trigger review and only changed identities fetch tagged README", async () => {
  const apps = [app("example"), app("another")];
  let readmes = 0;
  let replacement = false;
  let failed = false;
  const runtime = { github: async endpoint => {
    if (endpoint.includes("/readme?")) {
      readmes++;
      return { html_url: "https://github.com/owner/example/blob/v1.0.0/README.md", content: "" };
    }
    const repository = endpoint.split("/").slice(1, 3).join("/");
    if (failed && repository === "owner/example") throw new Error("network unavailable");
    const result = release(repository, "v1.0.0");
    if (repository === "owner/example") {
      result.id = 10;
      result.assets[0].id = replacement ? 12 : 11;
      result.assets[0].digest = replacement ? "sha256:replacement" : "sha256:original";
    }
    return result;
  } };
  const before = JSON.stringify(apps);
  const first = await scanCatalog(apps, runtime);
  const identities = seedIdentities(first);
  assert.equal(first.summary.unchanged, 2);
  assert.equal(readmes, 0);
  replacement = true;
  const second = await scanCatalog(apps, runtime, { identities });
  assert.deepEqual(second.summary, { total: 2, unchanged: 1, changed: 1, review: 0, unavailable: 0 });
  assert.equal(readmes, 1);
  assert.equal(second.results[0].verifiedIdentity, undefined);
  failed = true;
  const third = await scanCatalog([apps[0]], runtime, { identities });
  assert.equal(third.summary.unavailable, 1);
  assert.equal(third.results[0].verifiedIdentity, undefined);
  failed = false;
  const pending = await scanCatalog([apps[0]], runtime, { identities });
  assert.equal(pending.summary.changed, 1);
  assert.equal(readmes, 2);
  assert.equal(JSON.stringify(apps), before);
  const source = apps[0].currentRelease.source;
  const reviewed = applyReviews([apps[0]], pending, { changes: [{
    id: apps[0].id, baselineHash: fingerprint(apps[0]), version: "1.0.0", source,
    checkedAt: apps[0].currentRelease.checkedAt,
    architecture: { support: "both", source }, minimumMacOS: { version: "13", source },
    compatibility: { zh: "新版安装包", en: "New package", ja: "新しいパッケージ" },
    evidence: { version: "release and asset", architecture: "checked package", minimumMacOS: "checked minimum" }
  }] });
  assert.equal((await scanCatalog(reviewed, runtime, { identities })).summary.unchanged, 1);
  assert.equal(readmes, 2);
});

test("apply requires matching release, current baseline, trustworthy compatibility evidence and complete copy", () => {
  const original = [app("example"), app("another")];
  const source = "https://github.com/owner/example/releases/tag/v2.0.0";
  const report = { schemaVersion: 1, results: [{
    id: "example", baselineHash: fingerprint(original[0]), status: "changed", candidate: { version: "2.0.0", source }
  }] };
  const review = { id: "example", baselineHash: fingerprint(original[0]), version: "2.0.0", source, checkedAt: "2027-01-02",
    architecture: { support: "apple-silicon", source },
    minimumMacOS: { version: "14", source },
    compatibility: { zh: "需要 macOS 14。", en: "Requires macOS 14.", ja: "macOS 14以降が必要です。" },
    evidence: { version: "official release", architecture: "checked Mach-O arm64", minimumMacOS: "Info.plist and Mach-O deployment target" }
  };
  const approved = { changes: [review] };
  const changed = applyReviews(original, report, approved);
  assert.equal(changed[0].currentRelease.version, "2.0.0");
  assert.equal(changed[0].minimumMacOS.version, "14");
  assert.equal(changed[0].architecture.support, "apple-silicon");
  assert.equal(changed[0].currentRelease.compatibility.en, review.compatibility.en);
  assert.deepEqual(changed[1], original[1]);
  const sourceText = JSON.stringify(original, null, 2) + "\n";
  const updated = updateCatalogText(sourceText, changed);
  assert.deepEqual(JSON.parse(updated), changed);
  assert.ok(updated.includes(JSON.stringify(original[1], null, 2).split("\n").map(line => "  " + line).join("\n")));
  assert.throws(() => applyReviews(changed, report, approved), /stale/);
  assert.throws(() => applyReviews(original, report, { changes: [{ ...review, version: "3.0.0" }] }), /does not match/);
  assert.throws(() => applyReviews(original, report, { changes: [{ ...review, architecture: { support: "unverified", source } }] }), /incomplete/);
  assert.throws(() => applyReviews(original, report, { changes: [{ ...review, minimumMacOS: { kind: "unknown", source } }] }), /incomplete/);
  assert.throws(() => applyReviews(original, report, { changes: [{ ...review, source: "http://example.com" }] }), /Invalid/);
  assert.throws(() => applyReviews(original, report, { changes: [{ ...review, compatibility: { zh: "缺少翻译" } }] }), /localized/);
  assert.throws(() => applyReviews(original, { schemaVersion: 1, results: [{ id: "example", baselineHash: fingerprint(original[0]), status: "unavailable" }] }, approved), /Independent official/);
  assert.throws(() => applyReviews(original, { ...report, results: [{ ...report.results[0], status: "unchanged" }] }, approved), /No pending/);
  assert.deepEqual(applyReviews(original, report, { changes: [] }), original);
});

test("reviewed compatibility copy is shared by the website and desktop feed", () => {
  const original = readFileSync(new URL("../../website/data/apps.json", import.meta.url), "utf8");
  const catalog = JSON.parse(original);
  const id = "ezntfs";
  const app = catalog.find(item => item.id === id);
  app.currentRelease = { ...app.currentRelease, compatibility: { zh: "复核说明", en: "Reviewed compatibility", ja: "確認済み条件" } };
  app.compatibility = "复核说明";
  // The real catalog has both compact and multiline field layouts.
  assert.deepEqual(JSON.parse(updateCatalogText(original, catalog)), catalog);
  const feed = JSON.parse(desktopCatalog(catalog));
  assert.equal(feed.apps.find(item => item.id === id).translations.en.compatibility, "Reviewed compatibility");
  const template = readFileSync(new URL("../templates/index.html", import.meta.url), "utf8");
  const { document } = parseHTML(template);
  renderStaticCatalog(document, "ja", catalog, "https://ixiehao.github.io/MacBetter/ja.html");
  assert.ok(document.querySelector("#app-ezntfs .app-details").textContent.includes("確認済み条件"));
});

test("a concurrent maintenance run fails before it can overwrite the report", async () => {
  const root = mkdtempSync(join(tmpdir(), "macbetter-release-lock-"));
  const lock = join(root, "release.lock");
  let release;
  try {
    const first = withLock(lock, () => new Promise(resolve => { release = resolve; }));
    await Promise.resolve();
    assert.throws(() => withLock(lock, () => assert.fail("concurrent writer started")), /already using/);
    release();
    await first;
    assert.equal(existsSync(lock), false);
    await assert.rejects(withLock(lock, () => { throw new Error("failed scan"); }), /failed scan/);
    assert.equal(existsSync(lock), false);
    assert.equal(await withLock(lock, () => 42), 42);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI works when invoked through a symlink", { skip: process.platform === "win32" }, () => {
  const root = mkdtempSync(join(tmpdir(), "macbetter-release-cli-"));
  try {
    const entry = join(root, "check-releases.mjs");
    symlinkSync(fileURLToPath(new URL("../check-catalog-releases.mjs", import.meta.url)), entry);
    const result = spawnSync(process.execPath, [entry, "--help"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Discovery itself never edits the catalog/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an empty review skips generation and checks through the real CLI", () => {
  const root = mkdtempSync(join(tmpdir(), "macbetter-release-noop-"));
  try {
    for (const path of ["scripts", "website/data", "reports"]) mkdirSync(join(root, path), { recursive: true });
    const original = JSON.stringify([app()], null, 2) + "\n";
    writeFileSync(join(root, "website/data/apps.json"), original);
    writeFileSync(join(root, "reports/catalog-releases.json"), JSON.stringify({ schemaVersion: 1, results: [] }));
    const review = join(root, "reports/review.json");
    writeFileSync(review, JSON.stringify({ changes: [] }));
    for (const name of ["check-catalog-releases.mjs", "release-sources.mjs", "check-links.mjs"]) {
      copyFileSync(fileURLToPath(new URL(`../${name}`, import.meta.url)), join(root, "scripts", name));
    }
    symlinkSync(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
    const result = spawnSync(process.execPath, [join(root, "scripts/check-catalog-releases.mjs"), "--apply", review, "--sync"], {
      encoding: "utf8", env: { ...process.env, PATH: root }
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /No catalog changes/);
    assert.equal(readFileSync(join(root, "website/data/apps.json"), "utf8"), original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
