import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { parseHTML } from "linkedom";
import { createHostScheduler } from "./check-links.mjs";

const exec = promisify(execFile);
const versionPattern = /^(\d+(?:\.\d+){0,3})$/;
const macPackage = /(?:macos|mac[-_.]|darwin|\.dmg$|\.pkg$|apple.?silicon|universal)/i;
const screenityId = "kbbdabhdfibnancpjfhlkhafgdilcnji";
const chromeStable = "https://versionhistory.googleapis.com/v1/chrome/platforms/mac/channels/stable/versions?page_size=1";

export const OFFICIAL_PAGES = {
  libreoffice: "https://www.libreoffice.org/download/",
  imageoptim: "https://imageoptim.com/mac",
  krita: "https://krita.org/en/download/",
  vlc: "https://www.videolan.org/vlc/download-macosx.html",
  firefox: "https://product-details.mozilla.org/1.0/firefox_versions.json",
  thunderbird: "https://product-details.mozilla.org/1.0/thunderbird_versions.json",
  blender: "https://download.blender.org/release/",
  cog: "https://cog.losno.co/",
  screenity: `https://chromewebstore.google.com/detail/screenity-screen-recorder/${screenityId}`
};

function requireVersion(version, name) {
  if (typeof version !== "string" || !versionPattern.test(version)) {
    throw new Error(`No unambiguous official version found for ${name}`);
  }
  return version;
}

function newestNumeric(versions) {
  const valid = [...new Set(versions.filter(v => versionPattern.test(v)))];
  const parts = version => version.split(".").map(Number);
  return valid.sort((a, b) => {
    const x = parts(a), y = parts(b);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    }
    return 0;
  })[0];
}

function documentFrom(html) {
  const { document } = parseHTML(html);
  document.querySelectorAll("script,style,template,noscript,svg").forEach(element => element.remove());
  return document;
}

function pageText(html) {
  const document = documentFrom(html);
  return (document.body.innerText || document.textContent || "").replace(/\s+/g, " ").trim();
}

function pageRequirements(text) {
  const matches = [...text.matchAll(/macOS|Mac OS X|Apple Silicon|\bIntel\b|\bUniversal\b/gi)];
  return [...new Set(matches.map(match => text.slice(Math.max(0, match.index - 65), match.index + 100)))]
    .slice(0, 16);
}

function assetsFromLinks(document, page, pattern) {
  return [...document.querySelectorAll("a[href]")].flatMap(link => {
    try {
      const url = new URL(link.getAttribute("href"), page);
      const name = decodeURIComponent(url.pathname.split("/").at(-1));
      return url.protocol === "https:" && pattern.test(name) ? [{ name, url: url.href }] : [];
    } catch { return []; }
  });
}

export function repositoryFor(app) {
  const reference = app.currentRelease?.source;
  const url = new URL(reference);

  // The release source is more precise than the project repo for platform-specific releases.
  const path = url.hostname === "github.com" && url.pathname.includes("/releases/tag/")
    ? url.pathname.split("/").slice(1, 3).join("/")
    : new URL(app.github).hostname === "github.com"
      ? new URL(app.github).pathname.split("/").filter(Boolean).slice(0, 2).join("/") : "";
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(path) || path.split("/").some(s => s === "." || s === "..")) {
    throw new Error(`No GitHub release repository for ${app.id}`);
  }
  return path;
}

export function githubVersion(id, release) {
  const tag = release.tag_name;
  if (typeof tag !== "string" || !tag.trim()) throw new Error("Release has no tag");
  if (id === "orkas") {
    const versions = [...new Set((release.assets ?? []).flatMap(asset => {
      const match = asset.name.match(/^Orkas-(\d+(?:\.\d+){1,3})(?:-arm64|-x64)?\.dmg$/i);
      return match ? [match[1]] : [];
    }))];
    if (versions.length !== 1) throw new Error("Orkas Mac installer versions are missing or disagree");
    return versions[0];
  }

  let version = tag.replace(/^(?:release[-_]|Audacity-|mac-|v(?=\d))/i, "");
  if (id === "cyberduck" && /^\d+(?:-\d+){1,3}$/.test(version)) version = version.replaceAll("-", ".");
  if (id === "logseq" && /\bbeta\b/i.test(release.name ?? "") && !/beta/i.test(version)) version += " Beta";
  if (!/^\d[\w.+ -]*$/.test(version)) throw new Error(`Unsupported release tag format: ${tag}`);
  return version;
}

function releaseMatch(release, repository) {
  if (!release || release.draft || !release.html_url || typeof release.tag_name !== "string") return false;
  const url = new URL(release.html_url);
  return url.protocol === "https:" && url.hostname === "github.com" &&
    url.pathname.toLowerCase().startsWith(`/${repository.toLowerCase()}/releases/tag/`) &&
    decodeURIComponent(url.pathname.slice(url.pathname.indexOf("/releases/tag/") + "/releases/tag/".length)) === release.tag_name;
}

export function relevantRequirements(text) {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  const selected = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (/mac\s*os|os x|monterey|ventura|sonoma|sequoia|tahoe|golden gate|apple\s*silicon|\bintel\b|aarch64|arm64|x86_64|universal|deployment.target/i.test(lines[i])) {
      for (let j = Math.max(0, i - 1); j <= Math.min(i + 1, lines.length - 1); j++) selected.add(j);
    }
  }
  return [...selected].slice(0, 80).map(i => lines[i].trim().slice(0, 500)).filter(Boolean);
}

export function githubCandidate(app, release, repository) {
  if (!releaseMatch(release, repository)) throw new Error("Release repository or tag differs from official source");
  const allAssets = (release.assets ?? []).filter(asset => typeof asset.name === "string" && typeof asset.browser_download_url === "string");
  // Positive package hints only. An arm64 filename can contain a universal executable.
  const selected = allAssets.filter(asset => macPackage.test(asset.name));
  return {
    version: githubVersion(app.id, release), source: release.html_url, channel: "github",
    tag: release.tag_name, publishedAt: release.published_at ?? null, releaseId: release.id ?? null, prerelease: Boolean(release.prerelease),
    assets: (selected.length ? selected : allAssets).slice(0, 80).map(asset => ({
      name: asset.name, url: asset.browser_download_url, size: asset.size ?? null,
      id: asset.id ?? null, digest: asset.digest ?? null, updatedAt: asset.updated_at ?? null
    })),
    evidence: [{ source: release.html_url, lines: relevantRequirements(release.body ?? "") }],
    ...(app.id === "screenity" ? { distributionReview: true } : {})
  };
}

export function parseOfficialPage(id, html) {
  const page = OFFICIAL_PAGES[id];
  if (id === "firefox" || id === "thunderbird") {
    const field = id === "firefox" ? "LATEST_FIREFOX_VERSION" : "LATEST_THUNDERBIRD_VERSION";
    const version = requireVersion(JSON.parse(html)[field], id);
    const source = id === "firefox"
      ? `https://www.mozilla.org/en-US/firefox/${version}/system-requirements/`
      : `https://www.thunderbird.net/en-US/thunderbird/${version}/system-requirements/`;
    return { version, source, channel: "official", assets: [], evidence: [{ source: page, lines: [`${field} = ${version}`] }] };
  }
  const document = documentFrom(html);
  const text = pageText(html);
  let version, assets = [];
  if (id === "libreoffice") {
    assets = assetsFromLinks(document, page, /^LibreOffice_\d+(?:\.\d+){1,3}_MacOS_(?:aarch64|x86-64)\.dmg$/i)
      .filter(a => new URL(a.url).hostname === "download.documentfoundation.org" && new URL(a.url).pathname.includes("/stable/"));
    version = newestNumeric(assets.map(a => a.name.match(/^LibreOffice_([\d.]+)_MacOS_/)[1]));
    assets = assets.filter(a => a.name.startsWith(`LibreOffice_${version}_`));
  } else if (id === "imageoptim") {
    version = html.match(/<p\s+class=["']?download-info["']?[^>]*>\s*Version\s+(\d+(?:\.\d+){1,3})\b/i)?.[1];
  } else if (id === "krita") {
    version = document.querySelector("h1")?.textContent.match(/Download Krita\s+(\d+(?:\.\d+){1,3})\b/i)?.[1];
    assets = assetsFromLinks(document, page, /^krita-.*\.dmg$/i);
  } else if (id === "vlc") {
    version = document.querySelector("#downloadVersion")?.textContent.trim();
    assets = assetsFromLinks(document, page, /^vlc-.*\.dmg$/i);
  } else if (id === "cog") {
    const link = [...document.querySelectorAll("a[href]")].find(a => /Download v\d+ for Mac/.test(a.textContent));
    version = link?.textContent.match(/Download v(\d+) for Mac/)?.[1];
    if (link) assets = [{ name: "Cog for Mac", url: new URL(link.getAttribute("href"), page).href }];
  } else if (id === "screenity") {
    // Require the actual extension page, not the generic store landing/proxy page.
    if (!/Screenity - Screen Recorder/i.test(document.title) && !/Screenity - Screen Recorder/i.test(text)) {
      throw new Error("Chrome Web Store extension detail did not load");
    }
    version = text.match(/\bVersion\s*(\d+(?:\.\d+){1,3})\s*Updated\b/i)?.[1];
  } else {
    throw new Error(`No official page parser for ${id}`);
  }
  return {
    version: requireVersion(version, id), source: page, channel: "official", assets,
    evidence: [{ source: page, lines: pageRequirements(text) }]
  };
}

export function parseScreenityUpdate(xml, source) {
  const { document } = parseHTML(xml);
  const app = document.querySelector(`app[appid="${screenityId}"]`);
  const update = app?.querySelector("updatecheck");
  if (app?.getAttribute("status") !== "ok" || update?.getAttribute("status") !== "ok") {
    throw new Error("Chrome extension update response did not confirm Screenity");
  }
  const version = requireVersion(update.getAttribute("version"), "screenity");
  return { version, source: OFFICIAL_PAGES.screenity, channel: "official", assets: [],
    evidence: [{ source, lines: [`Chrome Web Store extension ${screenityId}: version ${version}`] }] };
}

async function screenityCandidate(runtime) {
  const chrome = requireVersion(JSON.parse(await runtime.page(chromeStable)).versions?.[0]?.version, "Chrome stable");
  const url = new URL("https://clients2.google.com/service/update2/crx");
  url.search = new URLSearchParams({
    response: "updatecheck", prodversion: chrome, acceptformat: "crx3", x: `id=${screenityId}&uc`
  }).toString();
  return parseScreenityUpdate(await runtime.page(url.href), url.href);
}

async function blenderCandidate(runtime) {
  const root = OFFICIAL_PAGES.blender;
  const index = documentFrom(await runtime.page(root));
  const directories = [...index.querySelectorAll("a[href]")].map(a => a.getAttribute("href"))
    .flatMap(href => { const m = href.match(/^Blender(\d+(?:\.\d+){1,2})\/$/); return m ? [m[1]] : []; });
  const remaining = [...directories];
  // Only stable Mac disk images count; a newly created empty or development directory does not.
  for (let attempt = 0; attempt < 3 && remaining.length; attempt++) {
    const series = newestNumeric(remaining);
    if (!series) break;
    remaining.splice(remaining.indexOf(series), 1);
    const source = new URL(`Blender${series}/`, root).href;
    const assets = assetsFromLinks(documentFrom(await runtime.page(source)), source,
      /^blender-\d+(?:\.\d+){1,3}-macos-(?:arm64|x64|universal)\.dmg$/i);
    const version = newestNumeric(assets.map(a => a.name.match(/^blender-([\d.]+)-macos-/)[1]));
    if (version) return { version, source, channel: "official",
      assets: assets.filter(a => a.name.startsWith(`blender-${version}-`)),
      evidence: [{ source, lines: [`Official stable Mac disk images for Blender ${version}`] }]
    };
  }
  throw new Error("No stable Mac DMG found in recent official Blender directories");
}

export async function discoverRelease(app, runtime) {
  if (app.id === "blender") return blenderCandidate(runtime);
  if (OFFICIAL_PAGES[app.id]) {
    try {
      if (app.id === "screenity") return await screenityCandidate(runtime);
      return parseOfficialPage(app.id, await runtime.page(OFFICIAL_PAGES[app.id]));
    } catch (error) {
      if (app.id !== "screenity") throw error;
      // The store can be client-rendered. A source release is only a candidate until the extension listing is reviewed.
      const repository = repositoryFor(app);
      const release = await runtime.github(`repos/${repository}/releases/latest`);
      const candidate = githubCandidate(app, release, repository);
      candidate.evidence.push({ source: OFFICIAL_PAGES.screenity, lines: ["Store version could not be confirmed automatically; compare the official extension listing."] });
      return candidate;
    }
  }
  let repository = repositoryFor(app);
  let release;
  if (app.id === "netnewswire") {
    const releases = await runtime.github(`repos/${repository}/releases?per_page=50`);
    release = releases.find(item => !item.prerelease && /^mac-/i.test(item.tag_name ?? "") && releaseMatch(item, repository));
    if (!release) throw new Error("No recent stable Mac release in NetNewsWire releases");
  } else {
    release = await runtime.github(`repos/${repository}/releases/latest`);
    if (!releaseMatch(release, repository)) {
      // GitHub keeps the old API route working after a repository rename.
      // Confirm the canonical owner/name from that same official repository
      // endpoint before accepting a release URL whose repository has changed.
      const canonical = await runtime.github(`repos/${repository}`);
      const name = canonical.full_name;
      if (typeof name !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(name) ||
          canonical.html_url !== `https://github.com/${name}` || !releaseMatch(release, name)) {
        throw new Error("Release repository or tag differs from official source");
      }
      repository = name;
    }
  }
  const candidate = githubCandidate(app, release, repository);
  if (candidate.prerelease) throw new Error("The latest release endpoint returned a pre-release");
  return candidate;
}

export async function collectReleaseEvidence(app, candidate, runtime) {
  if (candidate.channel === "github" && !candidate.distributionReview) {
    const repository = repositoryFor(app);
    try {
      const readme = await runtime.github(`repos/${repository}/readme?ref=${encodeURIComponent(candidate.tag)}`);
      const readmeText = Buffer.from(readme.content ?? "", "base64").toString("utf8");
      candidate.evidence.push({ source: readme.html_url, lines: relevantRequirements(readmeText) });
    } catch {
      candidate.evidence.push({ source: candidate.source, lines: ["Tagged README unavailable; verify source/build or package separately."] });
    }
  }
}

export function createReleaseRuntime({ hostDelay = 500, timeout = 25_000, command = exec, wait = delay } = {}) {
  const schedule = createHostScheduler(hostDelay);
  let githubBlocked;
  async function read(host, perform) {
    for (let attempt = 0; ; attempt++) {
      await schedule(host);
      try {
        return await perform();
      } catch (error) {
        const message = String(error.stderr || error.message).trim().slice(0, 240);
        const transient = /\bEOF\b|HTTP 50[0234]|returned error: 50[0234]|timed?\s*out|timeout|ETIMEDOUT|ECONNRESET|connection reset|empty reply|connection closed|failed to connect/i.test(message);
        if (!transient || attempt >= 2) throw new Error(message);
        await wait(1500 * (attempt + 1));
      }
    }
  }
  return {
    async github(endpoint) {
      if (githubBlocked) throw new Error(githubBlocked);
      return read("api.github.com", async () => {
        if (githubBlocked) throw new Error(githubBlocked);
        try {
          const { stdout } = await command("gh", ["api", "--hostname", "github.com", "--method", "GET", endpoint],
            { timeout, maxBuffer: 4_000_000 });
          return JSON.parse(stdout);
        } catch (error) {
          const message = String(error.stderr || error.message).trim().slice(0, 240);
          if (/rate limit|HTTP 429|authentication|gh auth login|GH_TOKEN/i.test(message)) {
            githubBlocked = "GitHub API throttled or authentication unavailable";
          }
          throw new Error(githubBlocked ?? message);
        }
      });
    },
    async page(source) {
      const url = new URL(source);
      if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid official HTTPS source");
      return read(url.hostname, async () => {
        const { stdout } = await command("curl", ["--fail", "--silent", "--show-error", "--location",
          "--proto", "=https", "--proto-redir", "=https", "--max-time", String(Math.ceil(timeout / 1000)),
          "--max-filesize", "3000000", "--user-agent", "MacBetter-ReleaseCheck/1.0 (+https://ixiehao.github.io/MacBetter/)", url.href],
        { timeout: timeout + 5000, maxBuffer: 3_500_000 });
        return stdout;
      });
    }
  };
}
