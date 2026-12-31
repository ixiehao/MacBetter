import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const root = new URL("../website/assets/icons/", import.meta.url);
const documentPath = new URL("SOURCES.md", root);
const startMarker = "<!-- icon-sources:start -->";
const endMarker = "<!-- icon-sources:end -->";
const tableHeader = "| App | Local file | Source |\n| --- | --- | --- |";
const sourceLabels = {
  "retained-local-asset": "Project (retained asset)",
  "official-icns-representation": "Official ICNS (unchanged 256px PNG)",
  "official-project-asset": "Original asset",
  "official-github-avatar": "Original asset",
  "generic-terminal-pictogram": "Original asset"
};
const { icons } = JSON.parse(readFileSync(new URL("sources.json", root), "utf8"));
const before = readFileSync(documentPath, "utf8");
const start = before.indexOf(startMarker);
const end = before.indexOf(endMarker);
if (start < 0 || end <= start || before.indexOf(startMarker, start + 1) !== -1 || before.indexOf(endMarker, end + 1) !== -1) {
  throw new Error("Missing or ambiguous icon sources table markers in SOURCES.md");
}

const escapeLabel = text => text.replace(/[\\|\[\]]/g, "\\$&").replace(/[\r\n]+/g, " ");
const escapeURL = url => url.replace(/[()|\s]/g, character => encodeURIComponent(character).replace(/\(/g, "%28").replace(/\)/g, "%29"));
const rows = icons.map(record => {
  const retained = record.kind === "retained-local-asset";
  const url = retained ? record.sourcePage : record.source;
  const parsed = URL.canParse(url) ? new URL(url) : null;
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new Error(`${record.id}: missing or invalid icon source URL`);
  }
  const file = basename(record.file);
  if (record.file !== `assets/icons/${file}`) throw new Error(`${record.id}: invalid icon source path`);
  if (!Object.hasOwn(sourceLabels, record.kind)) throw new Error(`${record.id}: unknown icon source kind`);
  const label = record.sourceLabel ?? sourceLabels[record.kind];
  return `| ${escapeLabel(record.name)} | [${escapeLabel(file)}](${escapeURL(file)}) | [${escapeLabel(label)}](${escapeURL(url)}) |`;
});
const after = `${before.slice(0, start)}${startMarker}\n${tableHeader}\n${rows.join("\n")}\n${before.slice(end)}`;
if (process.argv.includes("--check")) {
  if (before !== after) throw new Error("Stale icon sources table. Run npm run build:search.");
} else if (before !== after) {
  writeFileSync(documentPath, after);
}
console.log(`${icons.length} icon source rows ${process.argv.includes("--check") ? "verified" : "generated"}.`);
