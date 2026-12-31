import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

function fixture(t, script) {
  const root = mkdtempSync(join(tmpdir(), "macbetter-maintenance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  cpSync(new URL(`../${script}`, import.meta.url), join(root, "scripts", script));
  return {
    write(path, content) {
      const file = join(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, content);
    },
    read: path => readFileSync(join(root, path), "utf8"),
    run: (...args) => spawnSync(process.execPath, [join(root, "scripts", script), ...args], { encoding: "utf8" })
  };
}

const digest = text => createHash("sha256").update(text).digest("hex").slice(0, 12);

test("cache check detects cascading stale keys without writing, then build fixes them", t => {
  const f = fixture(t, "update-cache-keys.mjs");
  const files = {
    "website/assets/social-card.png": "share card bytes",
    "website/assets/tabler-icons.svg": "icons",
    "website/data/apps.json": "[]",
    "website/previews.js": "// preview",
    "website/seo.js": 'const card = "assets/social-card.png";',
    "website/app.js": 'import {} from "./seo.js"; dataURL.searchParams.set("v", "old");',
    "website/styles.css": 'body { background: url("assets/social-card.png"); }',
    "scripts/templates/index.html": '<link href="styles.css"><script src="app.js"></script><script src="previews.js"></script>'
  };
  for (const [file, content] of Object.entries(files)) f.write(file, content);
  const stale = f.run("--check");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Stale content hashes/);
  for (const [file, content] of Object.entries(files)) assert.equal(f.read(file), content);
  assert.equal(f.run().status, 0);
  assert.equal(f.run("--check").status, 0);
  assert.ok(f.read("website/app.js").includes(`seo.js?v=${digest(f.read("website/seo.js"))}`));
  assert.ok(f.read("scripts/templates/index.html").includes(`app.js?v=${digest(f.read("website/app.js"))}`));
  f.write("website/assets/social-card.png", "new share card bytes");
  assert.equal(f.run("--check").status, 1);
  assert.equal(f.run().status, 0);
  assert.equal(f.run("--check").status, 0);
  const app = f.read("website/app.js");
  f.write("website/data/apps.json", "[{}]");
  f.write("scripts/templates/index.html", "<<<<<<< HEAD\n=======\n>>>>>>> other\n");
  assert.match(f.run().stderr, /Resolve merge conflicts/);
  assert.equal(f.read("website/app.js"), app);
});

test("icon source generator preserves provenance and surrounding text, detects drift and is idempotent", t => {
  const f = fixture(t, "build-icon-sources.mjs");
  const dir = "website/assets/icons/";
  const original = {
    id: "new", name: "New | App", file: "assets/icons/new.svg", kind: "official-project-asset",
    source: "https://example.com/new.svg", sourceLabel: "Official v1 icon"
  };
  const retained = {
    id: "old", name: "Old App", file: "assets/icons/old.svg", kind: "retained-local-asset",
    sourcePage: "https://example.com/old"
  };
  const initial = "Provenance notes\n\n<!-- icon-sources:start -->\nold table\n<!-- icon-sources:end -->\n\nAdditional notes\n";
  f.write(dir + "sources.json", JSON.stringify({ icons: [original, retained] }));
  f.write(dir + "SOURCES.md", initial);
  assert.equal(f.run("--check").status, 1);
  assert.equal(f.read(dir + "SOURCES.md"), initial);
  assert.equal(f.run().status, 0);
  const generated = f.read(dir + "SOURCES.md");
  assert.ok(generated.startsWith("Provenance notes\n\n"));
  assert.ok(generated.endsWith("\n\nAdditional notes\n"));
  assert.ok(generated.includes("| New \\| App | [new.svg](new.svg) | [Official v1 icon](https://example.com/new.svg) |"));
  assert.ok(generated.includes("[Project (retained asset)](https://example.com/old)"));
  assert.equal(f.run("--check").status, 0);
  assert.equal(f.run().status, 0);
  assert.equal(f.read(dir + "SOURCES.md"), generated);
  f.write(dir + "sources.json", JSON.stringify({ icons: [{ ...original, source: "" }] }));
  assert.equal(f.run().status, 1);
  assert.equal(f.read(dir + "SOURCES.md"), generated);
});
