import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const website = resolve(dirname(fileURLToPath(import.meta.url)), "../website");
const iconRoot = resolve(website, "assets/icons");
const apps = JSON.parse(readFileSync(resolve(website, "data/apps.json"), "utf8"));
const records = JSON.parse(readFileSync(resolve(iconRoot, "sources.json"), "utf8")).icons;
const sources = new Map(records.map(record => [record.id, record]));
assert.equal(sources.size, records.length, "Duplicate icon source IDs");
assert.equal(sources.size, apps.length, "Source record count must match the catalog");
let optimized = 0;

for (const app of apps) {
  const url = new URL(app.icon, "https://macbetter.invalid/");
  assert.equal(url.origin, "https://macbetter.invalid", `${app.id}: external icon`);
  const path = resolve(website, `.${decodeURIComponent(url.pathname)}`);
  assert(path.startsWith(`${iconRoot}${sep}`), `${app.id}: icon outside assets/icons`);
  const bytes = readFileSync(path);
  const record = sources.get(app.id);
  assert(record, `${app.id}: missing source record`);
  assert.equal(relative(website, path).split(sep).join("/"), record.file, `${app.id}: source path mismatch`);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), record.sha256, `${app.id}: source hash mismatch`);
  if (path.endsWith(".svg")) {
    const svg = bytes.toString("utf8");
    assert(/<svg\b/.test(svg), `${app.id}: invalid SVG`);
    assert(!/<(?:script|foreignObject)\b/i.test(svg), `${app.id}: active SVG content`);
    assert(!/\son\w+\s*=/i.test(svg), `${app.id}: SVG event handler`);
    for (const match of svg.matchAll(/(?:href|xlink:href)\s*=\s*["']([^"']*)["']/gi)) {
      assert(!match[1] || /^(?:#|data:)/i.test(match[1]), `${app.id}: external SVG resource`);
    }
  } else if (path.endsWith(".png")) {
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", `${app.id}: invalid PNG`);
    assert(bytes.readUInt32BE(16) >= 32 && bytes.readUInt32BE(20) >= 32, `${app.id}: PNG too small`);
  } else {
    assert(path.endsWith(".jpg") && bytes[0] === 0xff && bytes[1] === 0xd8, `${app.id}: unsupported image`);
  }
  if (app.webIcon) {
    const prefix = `assets/web-icons/${app.id}-`;
    assert(app.webIcon.startsWith(prefix) && /^[0-9a-f]{12}\.webp$/.test(app.webIcon.slice(prefix.length)), `${app.id}: invalid web icon path`);
    const web = readFileSync(resolve(website, app.webIcon));
    const hash = createHash("sha256").update(web).digest("hex").slice(0, 12);
    assert.equal(app.webIcon, `${prefix}${hash}.webp`, `${app.id}: stale web icon hash`);
    assert(web.length < bytes.length, `${app.id}: web icon is larger than the original`);
    assert.equal(web.toString("ascii", 0, 4), "RIFF", `${app.id}: invalid web icon container`);
    assert.equal(web.toString("ascii", 8, 12), "WEBP", `${app.id}: invalid web icon type`);
    let dimensions;
    for (let offset = 12; offset + 8 <= web.length;) {
      const length = web.readUInt32LE(offset + 4);
      if (offset + 8 + length > web.length) break;
      if (web.toString("ascii", offset, offset + 4) === "VP8L" && length >= 5 && web[offset + 8] === 0x2f) {
        const packed = web.readUInt32LE(offset + 9);
        dimensions = [(packed & 0x3fff) + 1, ((packed >>> 14) & 0x3fff) + 1];
        break;
      }
      offset += 8 + length + (length % 2);
    }
    assert(dimensions?.every(size => size <= 104), `${app.id}: expected lossless WebP at 104 px or smaller`);
    optimized += 1;
  }
}
console.log(`${apps.length} source icons and ${optimized} optimized web icons checked.`);
