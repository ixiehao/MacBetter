import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { readCatalogMetadata } from "../catalog-content.mjs";
import { canonicalForLanguage, languageFromURL, languagePages, markdownPages, socialCardForLanguage } from "../../website/seo.js";
import { indexNowPayload } from "../submit-indexnow.mjs";

const root = new URL("../../website/", import.meta.url);
const apps = JSON.parse(readFileSync(new URL("data/apps.json", root), "utf8"));
const { copy, appCopy } = readCatalogMetadata();
for (const language of Object.keys(languagePages)) {
  test(`${language}: static HTML and schema expose the real catalog without JavaScript`, () => {
    const html = readFileSync(new URL(languagePages[language] || "index.html", root), "utf8");
    const { document } = parseHTML(html);
    const canonical = canonicalForLanguage(language);
    assert.equal(document.documentElement.lang, copy[language].htmlLang);
    assert.equal(document.title, copy[language].pageTitle);
    assert.equal(document.querySelector('meta[name="description"]').getAttribute("content"), copy[language].pageDescription);
    assert.equal(document.querySelector('link[rel="canonical"]').getAttribute("href"), canonical);
    assert.equal(document.querySelector('meta[property="og:url"]').getAttribute("content"), canonical);
    const shareURL = new URL(socialCardForLanguage(language));
    assert.equal(shareURL.pathname, `/MacBetter/assets/social-card${language === "en" ? "" : `-${language}`}.png`);
    const share = readFileSync(new URL(`assets/${shareURL.pathname.split("/").at(-1)}`, root));
    assert.equal(share.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(share.readUInt32BE(16), 1200);
    assert.equal(share.readUInt32BE(20), 630);
    for (const [selector, value] of [
      ['meta[property="og:image"]', shareURL.href], ['meta[name="twitter:image"]', shareURL.href],
      ['meta[property="og:image:type"]', "image/png"], ['meta[property="og:image:width"]', "1200"],
      ['meta[property="og:image:height"]', "630"], ['meta[property="og:image:alt"]', copy[language].pageTitle],
      ['meta[name="twitter:image:alt"]', copy[language].pageTitle]
    ]) assert.equal(document.querySelector(selector).getAttribute("content"), value);
    assert.equal(document.querySelectorAll("#app-grid > .app-card").length, apps.length);
    const videoEssential = document.querySelectorAll("#essentials-grid [data-essential-app]")[1];
    assert.equal(videoEssential.getAttribute("data-essential-app"), "clipglance");
    assert.equal(videoEssential.querySelector(".essentials-name").textContent, "ClipGlance");
    assert.equal(videoEssential.querySelector(".essentials-task").textContent, copy[language].essentialsTask.clipglance);
    assert.ok(videoEssential.querySelector(".essentials-minimum").textContent.includes("macOS 13+"));
    assert.equal(document.querySelector("[data-desktop-minimum]").textContent, "macOS 12+");
    assert.equal(document.querySelector(".system-version-guide").textContent, copy[language].systemVersionGuide);
    assert.ok(document.querySelector('#macos-filter option[value="12.7"]'));
    assert.ok(document.querySelector('#macos-filter option[value="12.0"]'));
    const version = document.querySelector("[data-desktop-version]").textContent.slice(1);
    assert.equal(document.querySelector('[data-i18n="desktopSigning"]').textContent, copy[language].desktopSigning);
    for (const [architecture, platform] of Object.entries({ arm64: "Mac-AppleSilicon", x86_64: "Mac-Intel" })) {
      assert.equal(document.querySelector(`[data-desktop-download="${architecture}"]`).href,
        `https://github.com/ixiehao/MacBetter/releases/download/v${version}/MacBetter-${version}-${platform}.dmg`);
    }
    const graph = JSON.parse(document.querySelector("#site-schema").textContent)["@graph"];
    assert.equal(graph.find(node => node["@type"] === "CollectionPage").url, canonical);
    const list = graph.find(node => node["@type"] === "ItemList");
    assert.equal(list.numberOfItems, apps.length);
    assert.equal(list.itemListElement.length, apps.length);
    const software = new Map(list.itemListElement.map(entry => [entry.item.name, entry.item]));
    for (const app of apps) {
      const card = document.getElementById(`app-${app.id}`);
      assert.equal(software.get(app.name)?.softwareVersion, app.currentRelease.version, app.id);
      const icon = card.querySelector("img.app-icon");
      assert.equal(icon.getAttribute("src"), app.webIcon ?? app.icon);
      assert.equal(icon.getAttribute("loading"), "lazy");
      assert.equal(icon.getAttribute("width"), "52");
      assert.equal(icon.getAttribute("height"), "52");
      assert.equal(card.querySelector(".card-summary").textContent, appCopy[language]?.[app.id]?.summary ?? app.summary);
      assert.equal(card.querySelector(".download-link").getAttribute("href"), app.download);
      assert.equal(card.dataset.chipSupport, app.architecture.support);
      assert.ok(card.querySelector(".app-chip").textContent.trim());
      const release = app.currentRelease;
      assert.equal(card.querySelector(".app-version").textContent, `${copy[language].versionLabel} ${release.version}`, app.id);
      assert.equal(card.querySelector(".version-source").href, release.source, app.id);
      assert.equal(card.querySelector(".app-details time").getAttribute("datetime"), release.checkedAt, app.id);
      const minimum = card.querySelector(".app-minimum").textContent;
      assert.ok(minimum.trim(), app.id);
      if (app.minimumMacOS.version) {
        assert.ok(minimum.includes(`macOS ${app.minimumMacOS.version}+`), app.id);
        if (app.minimumMacOS.intelVersion) {
          const expected = [`Apple Silicon: macOS ${app.minimumMacOS.version}+`, `Intel: macOS ${app.minimumMacOS.intelVersion}+`];
          const minimumRows = element => [...element.querySelectorAll(".minimum-os-line")].map(row => row.textContent);
          assert.deepEqual(minimumRows(card.querySelector(".app-minimum")), expected, app.id);
          const essential = document.querySelector(`[data-essential-app="${app.id}"] .essentials-minimum`);
          if (essential) assert.deepEqual(minimumRows(essential), expected, app.id);
        }
        assert.equal(card.querySelector(".minimum-source").href, app.minimumMacOS.source);
      }
      assert.equal(card.querySelector(".chip-source").href, app.architecture.source);
      assert.ok(document.querySelector('link[type="text/markdown"]'));
    }
    assert.equal(document.querySelectorAll("[data-language]").length, 3);
    for (const [alternate] of Object.entries(languagePages)) {
      const hreflang = alternate === "zh" ? "zh-CN" : alternate;
      assert.equal(document.querySelector(`link[hreflang="${hreflang}"]`).getAttribute("href"), canonicalForLanguage(alternate));
      assert.ok(document.querySelector(`a[data-language="${alternate}"][href]`));
    }
    const markdown = readFileSync(new URL(markdownPages[language], root), "utf8");
    for (const app of apps) {
      assert.ok(markdown.includes(`## ${app.name}\n`));
      assert.ok(markdown.includes(app.download));
      const section = markdown.split(`## ${app.name}\n`)[1].split("\n## ")[0];
      assert.ok(section.includes(`- ${copy[language].currentVersion}: ${app.currentRelease.version} · `), app.id);
      assert.ok(section.includes(app.currentRelease.checkedAt), app.id);
    }
    assert.doesNotMatch(html, /cloudflareinsights|analytics\.js|googletagmanager/);
  });
}

test("language URLs preserve old links and give explicit localized paths priority", () => {
  const base = "https://ixiehao.github.io/MacBetter/";
  assert.equal(languageFromURL(base), "en");
  assert.equal(languageFromURL(base, "ja"), "ja");
  assert.equal(languageFromURL(`${base}zh.html`, "ja"), "zh");
  assert.equal(languageFromURL(`${base}ja.html?lang=zh`, "en"), "zh");
  assert.equal(languageFromURL(`${base}?lang=en`, "zh"), "en");
  assert.equal(languageFromURL(`${base}?lang=invalid`, "zh"), "en");
});

test("sitemap contains only canonical language pages and llms links resolve locally", () => {
  const xml = readFileSync(new URL("sitemap.xml", root), "utf8");
  const urls = [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map(match => match[1]);
  assert.deepEqual(urls, Object.keys(languagePages).map(canonicalForLanguage));
  assert.doesNotMatch(xml, /\?lang=|<lastmod>|<changefreq>/);
  const llms = readFileSync(new URL("llms.txt", root), "utf8");
  for (const name of Object.values(markdownPages)) assert.ok(llms.includes(name));
});

test("IndexNow submits only the three canonical pages within its verified directory", () => {
  const payload = indexNowPayload();
  assert.equal(payload.host, "ixiehao.github.io");
  assert.equal(payload.keyLocation, "https://ixiehao.github.io/MacBetter/indexnow-key.txt");
  assert.deepEqual(payload.urlList, Object.keys(languagePages).map(canonicalForLanguage));
  assert.ok(payload.urlList.every(url => url.startsWith("https://ixiehao.github.io/MacBetter/")));
});
