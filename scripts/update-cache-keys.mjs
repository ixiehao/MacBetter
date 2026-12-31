import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const website = resolve(dirname(fileURLToPath(import.meta.url)), "../website");
const check = process.argv.includes("--check");
const pending = new Map();
const templatePath = resolve(website, "../scripts/templates/index.html");
const template = readFileSync(templatePath, "utf8");
if (/^(?:<<<<<<< |=======\s*$|>>>>>>> )/m.test(template)) {
  throw new Error("Resolve merge conflicts in scripts/templates/index.html before generating content.");
}
const digest = file => {
  const path = resolve(website, file);
  return createHash("sha256").update(pending.get(path) ?? readFileSync(path)).digest("hex").slice(0, 12);
};

function version(url) {
  const parts = new URL(url, "https://macbetter.invalid/");
  if (!["macbetter.invalid", "ixiehao.github.io"].includes(parts.hostname)) return url;
  const local = decodeURIComponent(parts.pathname).replace(/^\/MacBetter\//, "").replace(/^\//, "");
  if (!local) return url;
  const path = resolve(website, local);
  if (!path.startsWith(website + sep) || !existsSync(path) || !statSync(path).isFile()) return url;
  const prefix = url.split(/[?#]/, 1)[0];
  return `${prefix}?v=${digest(local)}${parts.hash}`;
}

function update(file, transform) {
  const path = resolve(website, file);
  const before = readFileSync(path, "utf8");
  const after = transform(before);
  if (after !== before) pending.set(path, after);
}

update("styles.css", source => source.replace(/url\((["'])([^"']+)\1\)/g, (_, quote, url) => `url(${quote}${version(url)}${quote})`));
update("seo.js", source => source.replace(/"(assets\/social-card(?:-zh|-ja)?\.png(?:\?v=[^"]+)?)"/g, (_, url) => `"${version(url)}"`));
update("app.js", source => source
  .replace(/from "\.\/seo\.js(?:\?v=[^"]+)?"/, `from "./seo.js?v=${digest("seo.js")}"`)
  .replace(/assets\/tabler-icons\.svg(?:\?v=[^"#]+)?#/g, `assets/tabler-icons.svg?v=${digest("assets/tabler-icons.svg")}#`)
  .replace(/dataURL\.searchParams\.set\("v", "[^"]+"\)/, `dataURL.searchParams.set("v", "${digest("data/apps.json")}")`));
update("../scripts/templates/index.html", template => template.replace(/((?:href|src|content)=")([^"\n]+)(")/g, (match, open, url, close) => {
  if (!url.includes("assets/") && !/^(?:styles\.css|app\.js|previews\.js|site\.webmanifest)(?:\?|$)/.test(url)) return match;
  return open + version(url) + close;
}));
if (check && pending.size) {
  throw new Error(`Stale content hashes: ${[...pending.keys()].map(path => relative(resolve(website, ".."), path)).join(", ")}. Run npm run build:search.`);
}
if (!check) {
  for (const [path, content] of pending) writeFileSync(path, content);
}
console.log(`${check ? "Verified" : "Updated"} content hashes for catalog, scripts, styles, and local assets.`);
