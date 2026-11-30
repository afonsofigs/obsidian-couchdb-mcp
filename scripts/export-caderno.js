#!/usr/bin/env node
// Exports the live markdown notes of a Self-hosted LiveSync vault (CouchDB) as zip
// files that Caderno's import accepts, plus a Markdown report and a JSON manifest.
//
// Reads through obsidian-sync-mcp's Vault (livesync-commonlib: chunks, E2E
// encryption, path obfuscation), and only through a read-only guard: every
// request that is not a read is refused and counted. Configuration comes from
// the environment; see README.md ("Export for Caderno").

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { zipSync } from "fflate";
// The copy obsidian-sync-mcp resolves (hoisted), so the logger is the one the Vault uses.
import { setGlobalLogFunction, LEVEL_NOTICE } from "octagonal-wheels/common/logger";
import { isPathProbablyObfuscated, decrypt } from "octagonal-wheels/encryption/encryption";
import { startReadGuard } from "./couchdb-read-guard.js";

// --- Configuration ---

const env = process.env;
const COUCHDB_URL = env.COUCHDB_URL;
const COUCHDB_DATABASE = env.COUCHDB_DATABASE ?? "obsidian";
const COUCHDB_USER = env.COUCHDB_USER ?? env.COUCHDB_USERNAME;
const COUCHDB_PASSWORD = env.COUCHDB_PASSWORD;
const COUCHDB_PASSPHRASE = env.COUCHDB_PASSPHRASE || undefined;
const COUCHDB_OBFUSCATE_PROPERTIES = env.COUCHDB_OBFUSCATE_PROPERTIES === "true";
// Default name: obsidian-vault-<UTC time of the first CouchDB request>, set after the read.
let EXPORT_NAME = env.EXPORT_NAME || undefined;
const EXPORT_DIR = env.EXPORT_DIR || join(process.cwd(), "caderno-export");
const GUARD_LOG = env.GUARD_LOG || undefined;
const PREVIOUS_MANIFEST = env.PREVIOUS_MANIFEST || undefined;

for (const [name, value] of Object.entries({ COUCHDB_URL, COUCHDB_USER, COUCHDB_PASSWORD })) {
  if (!value) {
    console.error(`${name} is required`);
    process.exit(1);
  }
}
if (EXPORT_NAME !== undefined && (EXPORT_NAME.startsWith(".") || EXPORT_NAME.includes("/") || EXPORT_NAME === "__MACOSX")) {
  console.error("EXPORT_NAME must be a plain folder name that does not start with '.'");
  process.exit(1);
}
// Loaded before the read, so a bad path stops the run before it touches CouchDB.
const previous = PREVIOUS_MANIFEST ? JSON.parse(readFileSync(PREVIOUS_MANIFEST, "utf8")) : undefined;
if (previous && (!Array.isArray(previous.notes) || !Array.isArray(previous.leftOut))) {
  console.error("PREVIOUS_MANIFEST has no notes or leftOut list");
  process.exit(1);
}

// --- Caderno import rules (second-brain-mcp: src/lib/server/notes/transfer.ts, scope.ts,
// src/lib/notes/limits.ts, src/lib/server/skills/constants.ts). Kept in step by hand. ---

const CADERNO = {
  maxFiles: 5000,
  maxTotalBytes: 50 * 1024 * 1024,
  maxNoteBytes: 256 * 1024,
  maxPathLength: 512,
};

/** Caderno's normalizeNotePath, returning the reason instead of throwing. */
function cadernoNotePath(input) {
  const trimmed = input.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (trimmed === "") return { refused: "empty path" };
  const segments = trimmed.split("/").map((s) => s.trim());
  if (segments[0].startsWith("@")) return { refused: 'first folder or name starts with "@"' };
  for (const s of segments) {
    if (s === "") return { refused: "empty folder or file name" };
    if (s === "." || s === "..") return { refused: `"${s}" as a name` };
    // eslint-disable-next-line no-control-regex
    const bad = s.match(/[\u0000-\u001f[\]|#^]/);
    if (bad) {
      const ch = bad[0];
      const shown = ch.charCodeAt(0) < 0x20 ? `control character U+${ch.charCodeAt(0).toString(16).padStart(4, "0")}` : `"${ch}"`;
      return { refused: `name contains ${shown}` };
    }
  }
  const path = segments.join("/");
  if (path.length > CADERNO.maxPathLength) {
    return { refused: `path has ${path.length} characters (max ${CADERNO.maxPathLength}, ".md" included)` };
  }
  return { path: /\.md$/i.test(path) ? path : `${path}.md` };
}

const fold = (text) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase().trim();
const noteName = (path) => (path.split("/").pop() ?? path).replace(/\.md$/i, "");
const isSkillNote = (path) => path.split("/").at(-2) === "Skills";
const isPlaybookNote = (path) => fold(noteName(path)) === "playbook";
const hasHiddenSegment = (path) => /(^|\/)\./.test(path);

// --- Helpers ---

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const kb = (n) => `${(n / 1024).toFixed(1)} KB`;
const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;
const md = (s) => String(s).replace(/([\\`*_[\]|<>])/g, "\\$1");
const code = (s) => "`" + String(s).replace(/`/g, "ˋ") + "`";

function ancestors(path) {
  const parts = path.split("/").slice(0, -1);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

function extensionKind(path) {
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  if (["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "heic", "avif"].includes(ext)) return "image";
  if (ext === "pdf") return "pdf";
  if (ext === "canvas") return "canvas";
  if (ext === "base") return "base";
  if (["mp3", "m4a", "wav", "ogg", "webm", "mp4", "mov"].includes(ext)) return "audio/video";
  if (ext === "md") return "markdown (other case)";
  return ext ? `other (.${ext})` : "other (no extension)";
}

/** Bytes of a note as the vault returns it: chunks joined; binary entries decoded per chunk. */
function noteBytes(entry) {
  const data = entry.data;
  if (typeof data === "string") return { bytes: Buffer.from(data, "utf8"), text: data, legacy: true };
  if (!Array.isArray(data)) throw new Error("entry has no data");
  if ((entry.datatype ?? entry.type) === "newnote") {
    return { bytes: Buffer.concat(data.map((c) => Buffer.from(c, "base64"))), binary: true };
  }
  const text = data.join("");
  return { bytes: Buffer.from(text, "utf8"), text };
}

// Attachment embeds: ![[file.ext]] with an extension other than .md, or ![alt](local file).
const EMBED_WIKI = /!\[\[([^\]|#^]+?)(?:[|#^][^\]]*)?\]\]/g;
const EMBED_MD = /!\[[^\]]*\]\((?!https?:|data:)([^)\s]+)[^)]*\)/g;
function countAttachmentEmbeds(text) {
  let n = 0;
  for (const m of text.matchAll(EMBED_WIKI)) if (/\.[a-z0-9]{1,5}$/i.test(m[1].trim()) && !/\.md$/i.test(m[1].trim())) n++;
  for (const m of text.matchAll(EMBED_MD)) if (!/\.md$/i.test(m[1])) n++;
  return n;
}

// --- Logging and errors from the library ---

let libraryErrors = 0;
setGlobalLogFunction((message, level) => {
  if ((level ?? 0) < LEVEL_NOTICE) return;
  const text = typeof message === "string" ? message : message instanceof Error ? message.message : "(object)";
  console.log(`[livesync] ${text}`);
});
process.on("unhandledRejection", (reason) => {
  libraryErrors++;
  console.log(`[export] unhandled rejection: ${reason?.message ?? reason}`);
});
process.on("uncaughtException", (err) => {
  libraryErrors++;
  console.log(`[export] uncaught exception: ${err.message}`);
});

// --- Read the vault ---

const guard = await startReadGuard({ upstream: COUCHDB_URL, logFile: GUARD_LOG });
console.log(`[export] read-only guard on ${guard.url} -> CouchDB`);

const distDir = join(dirname(fileURLToPath(import.meta.resolve("obsidian-sync-mcp/package.json"))), "dist");
const vaultFile = readdirSync(distDir).find((f) => /^vault-[A-Z0-9]+\.js$/.test(f));
if (!vaultFile) throw new Error(`obsidian-sync-mcp Vault module not found in ${distDir}`);
const { Vault } = await import(join(distDir, vaultFile));

const vault = new Vault({
  couchdbUrl: guard.url,
  couchdbUser: COUCHDB_USER,
  couchdbPassword: COUCHDB_PASSWORD,
  database: COUCHDB_DATABASE,
  passphrase: COUCHDB_PASSPHRASE,
  obfuscatePaths: COUCHDB_OBFUSCATE_PROPERTIES,
});
await vault.init();
const ldb = vault.manipulator.liveSyncLocalDB;
const pdb = ldb.localDatabase;
const dbInfo = await pdb.info();
console.log(`[export] database ${COUCHDB_DATABASE}: ${dbInfo.doc_count} documents, ${dbInfo.doc_del_count} deleted`);

// Every document id (no bodies), so nothing depends on how _all_docs collates ranges.
const ids = [];
{
  let startkey;
  for (;;) {
    const page = await pdb.allDocs({ limit: 2000, ...(startkey === undefined ? {} : { startkey, skip: 1 }) });
    for (const row of page.rows) ids.push(row.id);
    if (page.rows.length < 2000) break;
    startkey = page.rows.at(-1).id;
  }
}
const chunkIds = ids.filter((id) => id.startsWith("h:"));
const designIds = ids.filter((id) => id.startsWith("_design/"));
const otherIds = ids.filter((id) => !id.startsWith("h:") && !id.startsWith("_design/"));
console.log(`[export] ${ids.length} ids: ${chunkIds.length} chunks, ${designIds.length} design docs, ${otherIds.length} others`);

const docs = [];
for (let i = 0; i < otherIds.length; i += 200) {
  const res = await pdb.allDocs({ keys: otherIds.slice(i, i + 200), include_docs: true, conflicts: true });
  for (const row of res.rows) if (row.doc) docs.push(row.doc);
}

const internal = []; // { id, type }
const hiddenSync = []; // { path, id, deleted }
const softDeleted = []; // { path, type }
const leftOut = []; // { path, kind }
const notes = []; // meta docs of live .md notes
let legacyEntries = 0;

async function realPath(doc) {
  let path = doc.path ?? doc._id;
  if (isPathProbablyObfuscated(path)) {
    if (!COUCHDB_PASSPHRASE) throw new Error("Paths are obfuscated: set COUCHDB_PASSPHRASE");
    path = await decrypt(path, COUCHDB_PASSPHRASE, false);
  }
  return path;
}

for (const doc of docs) {
  const id = doc._id;
  const isFileEntry = doc.type === "plain" || doc.type === "newnote" || ((!doc.type || doc.type === "notes") && "data" in doc);
  if (doc.type === "leaf") {
    chunkIds.push(id);
    continue;
  }
  if (!isFileEntry) {
    internal.push({ id, type: doc.type ?? "(none)" });
    continue;
  }
  const path = await realPath(doc);
  const deleted = !!(doc.deleted || doc._deleted);
  // Size and mtime from the metadata (no chunk reads), so a later run can see changes.
  const meta = { size: doc.size ?? null, mtime: doc.mtime ?? null };
  const prefix = ["i:", "ix:", "ps:"].find((p) => id.startsWith(p) || path.startsWith(p));
  if (prefix) {
    hiddenSync.push({ path: path.startsWith(prefix) ? path.slice(prefix.length) : path, id: prefix, deleted, ...meta });
    continue;
  }
  if (deleted) {
    softDeleted.push({ path, type: doc.type });
    continue;
  }
  if (!doc.type || doc.type === "notes") legacyEntries++;
  if (hasHiddenSegment(path)) leftOut.push({ path, kind: "hidden (a name starts with '.')", ...meta });
  else if (!path.endsWith(".md")) leftOut.push({ path, kind: extensionKind(path), ...meta });
  else notes.push({ doc, path });
}
notes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
console.log(`[export] ${notes.length} live notes, ${leftOut.length} other live files, ${softDeleted.length} soft-deleted, ${hiddenSync.length} hidden-file sync docs`);

// Content of each note, through the library's chunk assembly.
const exported = [];
const readFailures = [];
for (const [i, { doc, path }] of notes.entries()) {
  try {
    const entry = await vault.manipulator.getByMeta(doc);
    const { bytes, text, binary, legacy } = noteBytes(entry);
    exported.push({
      path,
      bytes,
      text: text ?? new TextDecoder().decode(bytes),
      binary: !!binary,
      legacy: !!legacy,
      wellFormed: text === undefined ? true : text.isWellFormed(),
      sizeField: doc.size,
      conflicts: doc._conflicts?.length ?? 0,
      mtime: doc.mtime,
    });
  } catch (err) {
    readFailures.push({ path, error: err.message });
  }
  if (i % 50 === 49) {
    ldb.clearCaches();
    console.log(`[export] read ${i + 1}/${notes.length}`);
  }
}
ldb.clearCaches();
await vault.close();
console.log(`[export] read ${exported.length} notes, ${readFailures.length} failures`);

// --- Caderno checks ---

const utf8Fatal = new TextDecoder("utf-8", { fatal: true });
for (const n of exported) {
  const check = cadernoNotePath(n.path);
  n.cadernoPath = check.path;
  n.refused = check.refused;
  n.renamed = check.path !== undefined && check.path !== n.path;
  n.oversized = n.bytes.length > CADERNO.maxNoteBytes;
  n.hasNul = n.text.includes("\u0000");
  n.bom = n.bytes[0] === 0xef && n.bytes[1] === 0xbb && n.bytes[2] === 0xbf;
  try {
    utf8Fatal.decode(n.bytes);
    n.validUtf8 = true;
  } catch {
    n.validUtf8 = false;
  }
  n.notNfc = n.path !== n.path.normalize("NFC");
  n.skill = check.path !== undefined && isSkillNote(check.path);
  n.playbook = check.path !== undefined && !n.skill && isPlaybookNote(check.path);
  n.embeds = countAttachmentEmbeds(n.text);
  n.sha256 = sha256(n.bytes);
}

const byLower = new Map();
for (const n of exported) {
  const key = (n.cadernoPath ?? n.path).toLowerCase();
  byLower.set(key, [...(byLower.get(key) ?? []), n.path]);
}
const caseNoteGroups = [...byLower.values()].filter((g) => g.length > 1);
const byNormalized = new Map();
for (const n of exported.filter((n) => n.cadernoPath)) {
  byNormalized.set(n.cadernoPath, [...(byNormalized.get(n.cadernoPath) ?? []), n.path]);
}
const normalizedCollisions = [...byNormalized.entries()].filter(([, g]) => g.length > 1);

const folders = new Set(exported.flatMap((n) => ancestors(n.path)));
const folderByLower = new Map();
for (const f of folders) folderByLower.set(f.toLowerCase(), [...(folderByLower.get(f.toLowerCase()) ?? []), f]);
const caseFolderGroups = [...folderByLower.values()].filter((g) => g.length > 1);
const notNfcFolders = [...folders].filter((f) => f !== f.normalize("NFC"));

// --- Zip parts ---

const parts = [];
{
  let current = { notes: [], bytes: 0 };
  for (const n of exported) {
    if (current.notes.length + 1 > CADERNO.maxFiles || current.bytes + n.bytes.length > CADERNO.maxTotalBytes) {
      parts.push(current);
      current = { notes: [], bytes: 0 };
    }
    current.notes.push(n);
    current.bytes += n.bytes.length;
  }
  if (current.notes.length > 0 || parts.length === 0) parts.push(current);
}

// 2026-11-30T19:15:02.123Z -> 20261130T191502Z (no ":" so the name is valid on every OS).
EXPORT_NAME ??= `obsidian-vault-${guard.stats.firstRequestAt.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`;
for (const [i, part] of parts.entries()) {
  part.file = parts.length === 1 ? `${EXPORT_NAME}.zip` : `${EXPORT_NAME}-part${i + 1}-of-${parts.length}.zip`;
}
const reportFile = join(EXPORT_DIR, `${EXPORT_NAME}-report.md`);
const manifestFile = join(EXPORT_DIR, `${EXPORT_NAME}-manifest.json`);
const existing = [...parts.map((p) => join(EXPORT_DIR, p.file)), reportFile, manifestFile].filter((f) => existsSync(f));
if (existing.length > 0) {
  console.error(`[export] refusing to overwrite: ${existing.join(", ")}`);
  await guard.close();
  process.exit(1);
}

mkdirSync(EXPORT_DIR, { recursive: true });
const zipTime = new Date();
for (const part of parts) {
  const files = {};
  for (const n of part.notes) {
    files[`${EXPORT_NAME}/${n.path}`] = [new Uint8Array(n.bytes.buffer, n.bytes.byteOffset, n.bytes.length), { mtime: zipTime }];
    n.part = part.file;
  }
  const zip = zipSync(files, { level: 6 });
  writeFileSync(join(EXPORT_DIR, part.file), zip);
  part.zipBytes = zip.length;
  part.sha256 = sha256(zip);
  console.log(`[export] wrote ${part.file}: ${part.notes.length} notes, ${mb(part.bytes)} unpacked, ${mb(zip.length)} zipped`);
}

await guard.close();
const read = {
  startedAt: guard.stats.firstRequestAt,
  endedAt: guard.stats.lastRequestAt,
  lastResponseAt: guard.stats.lastResponseAt,
};
console.log(`[export] CouchDB read: first request ${read.startedAt}, last request ${read.endedAt}`);

// --- Changes since a previous export (PREVIOUS_MANIFEST) ---

const leftOutAll = [...leftOut, ...hiddenSync.filter((h) => !h.deleted).map((h) => ({ path: h.path, kind: `LiveSync hidden-file sync (${h.id})`, size: h.size, mtime: h.mtime }))];
let changes;
if (previous) {
  const byPath = (list) => new Map(list.map((x) => [x.path, x]));
  const prevNotes = byPath(previous.notes);
  const curNotes = byPath(exported);
  const removedNotes = previous.notes.filter((n) => !curNotes.has(n.path));
  const removedByHash = new Map(removedNotes.map((n) => [n.sha256, n.path]));
  const prevLeft = byPath(previous.leftOut);
  const curLeft = byPath(leftOutAll);
  const prevLeftHasMeta = previous.leftOut.length > 0 && previous.leftOut.every((f) => "size" in f && "mtime" in f);
  changes = {
    file: basename(PREVIOUS_MANIFEST),
    generatedAt: previous.generatedAt ?? null,
    readStartedAt: previous.read?.startedAt ?? null,
    notes: {
      changed: exported
        .filter((n) => prevNotes.has(n.path) && prevNotes.get(n.path).sha256 !== n.sha256)
        .map((n) => ({ path: n.path, bytesBefore: prevNotes.get(n.path).bytes, bytesAfter: n.bytes.length })),
      added: exported
        .filter((n) => !prevNotes.has(n.path))
        .map((n) => ({ path: n.path, bytes: n.bytes.length, sameBytesAs: removedByHash.get(n.sha256) ?? null })),
      removed: removedNotes.map((n) => ({ path: n.path, bytes: n.bytes })),
    },
    leftOut: {
      comparable: prevLeftHasMeta ? "path, kind, size and mtime" : "path and kind only",
      added: leftOutAll.filter((f) => !prevLeft.has(f.path)).map((f) => f.path),
      removed: previous.leftOut.filter((f) => !curLeft.has(f.path)).map((f) => f.path),
      changed: leftOutAll
        .filter((f) => {
          const p = prevLeft.get(f.path);
          if (!p) return false;
          return p.kind !== f.kind || (prevLeftHasMeta && (p.size !== f.size || p.mtime !== f.mtime));
        })
        .map((f) => f.path),
    },
  };
  const c = changes.notes;
  console.log(`[export] since ${changes.file}: ${c.changed.length} notes changed, ${c.added.length} added, ${c.removed.length} removed; left out: ${changes.leftOut.added.length} added, ${changes.leftOut.removed.length} removed, ${changes.leftOut.changed.length} changed`);
}

// --- Manifest and report ---

const manifest = {
  generatedAt: zipTime.toISOString(),
  read,
  database: COUCHDB_DATABASE,
  wrapper: EXPORT_NAME,
  parts: parts.map((p) => ({ file: p.file, notes: p.notes.length, unpackedBytes: p.bytes, zipBytes: p.zipBytes, sha256: p.sha256 })),
  notes: exported.map((n) => ({
    path: n.path,
    bytes: n.bytes.length,
    sha256: n.sha256,
    part: n.part,
    conflicts: n.conflicts,
    caderno: { path: n.cadernoPath ?? null, refused: n.refused ?? null, oversized: n.oversized, skill: n.skill, playbook: n.playbook },
  })),
  leftOut: leftOutAll,
  readFailures,
  guard: { allowed: guard.stats.allowed, rejected: guard.stats.rejected, rejectedRequests: guard.stats.rejectedRequests, allowedByKind: guard.stats.allowedByKind },
  ...(changes ? { changesSincePrevious: changes } : {}),
};
writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));

const list = (items, fmt) => (items.length === 0 ? "None.\n" : items.map((x) => `- ${fmt(x)}`).join("\n") + "\n");
const section = (title, body) => `## ${title}\n\n${body}\n`;
const totalBytes = exported.reduce((s, n) => s + n.bytes.length, 0);
const refused = exported.filter((n) => n.refused);
const renamed = exported.filter((n) => n.renamed);
const oversized = exported.filter((n) => n.oversized);
const conflicted = exported.filter((n) => n.conflicts > 0);
const sizeMismatch = exported.filter((n) => typeof n.sizeField === "number" && n.sizeField !== n.bytes.length);
const leftOutByKind = {};
for (const f of manifest.leftOut) leftOutByKind[f.kind] = (leftOutByKind[f.kind] ?? 0) + 1;

let report = `# Obsidian vault export for Caderno\n\n`;
report += `Generated ${zipTime.toISOString()} from CouchDB database ${code(COUCHDB_DATABASE)} (${dbInfo.doc_count} documents) through obsidian-sync-mcp's Vault (livesync-commonlib), behind a read-only guard.\n\n`;
report += section(
  "CouchDB read",
  "Times in UTC, recorded by the read-only guard from the requests themselves. The export holds the vault as it was during this window.\n\n" +
    [
      `| | |`,
      `| --- | --- |`,
      `| Start (first request) | ${read.startedAt} |`,
      `| End (last request) | ${read.endedAt} |`,
      `| Last response finished | ${read.lastResponseAt} |`,
    ].join("\n") +
    "\n",
);
report += section(
  "Summary",
  [
    `| | |`,
    `| --- | --- |`,
    `| Wrapper folder | ${code(EXPORT_NAME)} |`,
    `| Notes exported | ${exported.length} (${mb(totalBytes)}) |`,
    `| Folders | ${folders.size} |`,
    `| Zip files | ${parts.length} |`,
    `| Live files left out | ${manifest.leftOut.length} |`,
    `| Soft-deleted entries skipped | ${softDeleted.length} |`,
    `| Notes over 256 KB | ${oversized.length} |`,
    `| Paths Caderno refuses | ${refused.length} |`,
    `| Paths Caderno changes | ${renamed.length} |`,
    `| Notes with LiveSync conflicts | ${conflicted.length} |`,
    `| Notes that could not be read | ${readFailures.length} |`,
    `| Guard: requests allowed / rejected | ${guard.stats.allowed} / ${guard.stats.rejected} |`,
    `| Library errors caught | ${libraryErrors} |`,
    ...(changes
      ? [`| Notes since ${code(changes.file)} | ${changes.notes.changed.length} changed, ${changes.notes.added.length} added, ${changes.notes.removed.length} removed |`]
      : []),
  ].join("\n") + "\n",
);
if (changes) {
  const c = changes.notes;
  const lo = changes.leftOut;
  report += section(
    "Changes since the previous export",
    `Compared with ${code(changes.file)} (generated ${changes.generatedAt ?? "at an unknown time"}${changes.readStartedAt ? `, read started ${changes.readStartedAt}` : ""}). A note is changed when its path is the same and its SHA-256 differs. A note that moved shows as removed at the old path and added at the new one.\n\n` +
      `Notes changed (${c.changed.length}):\n\n` +
      list(c.changed, (n) => `${code(n.path)}: ${n.bytesBefore} -> ${n.bytesAfter} bytes`) +
      `\nNotes added (${c.added.length}):\n\n` +
      list(c.added, (n) => `${code(n.path)}: ${n.bytes} bytes${n.sameBytesAs ? `, same bytes as removed ${code(n.sameBytesAs)}` : ""}`) +
      `\nNotes removed (${c.removed.length}):\n\n` +
      list(c.removed, (n) => `${code(n.path)}: ${n.bytes} bytes before`) +
      `\nFiles left out: compared by ${lo.comparable}.` +
      (lo.comparable === "path and kind only"
        ? " The previous manifest holds no size, mtime or hash for left-out files, so a change to the content of a left-out file at the same path is not detected.\n\n"
        : " Content changes that keep the size and mtime are not detected (left-out files are not read).\n\n") +
      `Added (${lo.added.length}):\n\n` +
      list(lo.added, code) +
      `\nRemoved (${lo.removed.length}):\n\n` +
      list(lo.removed, code) +
      `\nChanged (${lo.changed.length}):\n\n` +
      list(lo.changed, code),
  );
}
report += section(
  "Zip files",
  `Each zip holds one top folder, ${code(EXPORT_NAME)}, which the import drops. Import the parts one after the other; no note is in two parts.\n\n` +
    list(parts, (p) => `${code(p.file)}: ${p.notes.length} notes, ${mb(p.bytes)} unpacked, ${mb(p.zipBytes)} zipped, sha256 ${code(p.sha256.slice(0, 16))}`),
);
report += section(
  "Notes that could not be read",
  readFailures.length === 0 ? "None. Every live note was read and exported.\n" : list(readFailures, (f) => `${code(f.path)}: ${md(f.error)}`),
);
report += section(
  "Notes over 256 KB",
  "Caderno's import skips each of these notes and names it after the import; the rest of the zip is imported. They are in the zip.\n\n" +
    list(oversized, (n) => `${code(n.path)}: ${kb(n.bytes.length)}`),
);
report += section(
  "Paths Caderno refuses",
  "The import leaves these notes out and lists them as ignored. They are in the zip with their vault path, unchanged.\n\n" +
    list(refused, (n) => `${code(n.path)}: ${md(n.refused)}`),
);
report += section(
  "Paths Caderno changes",
  "Caderno trims spaces at the start and end of every folder and file name, and reads a backslash as a folder separator. These notes get a different path in Caderno.\n\n" +
    list(renamed, (n) => `${code(n.path)} becomes ${code(n.cadernoPath)}`),
);
report += section(
  "Two notes, one path in Caderno",
  "After Caderno's changes, these notes land on the same path: the first (in zip order) is created, the next is skipped as existing, or replaces it with \"Replace notes that already exist\".\n\n" +
    list(normalizedCollisions, ([p, g]) => `${code(p)}: ${g.map(code).join(", ")}`),
);
report += section(
  "LiveSync conflicts",
  "These notes have unresolved conflicting revisions in CouchDB. The export holds the winning revision only.\n\n" +
    list(conflicted, (n) => `${code(n.path)}: ${n.conflicts} conflicting revision${n.conflicts === 1 ? "" : "s"}`),
);
const contentIssues = [
  ...exported.filter((n) => n.hasNul).map((n) => `${code(n.path)}: holds a NUL character. PostgreSQL refuses it, and the import stops at this note with an error (notes before it stay imported).`),
  ...exported.filter((n) => n.bom).map((n) => `${code(n.path)}: starts with a byte order mark, which the import's UTF-8 decoding drops.`),
  ...exported.filter((n) => !n.validUtf8).map((n) => `${code(n.path)}: not valid UTF-8; the import replaces the bad bytes with U+FFFD.`),
  ...exported.filter((n) => !n.wellFormed).map((n) => `${code(n.path)}: the vault text has a lone surrogate, written to the zip as U+FFFD.`),
  ...exported.filter((n) => n.binary).map((n) => `${code(n.path)}: stored by LiveSync as binary; exported as its decoded bytes.`),
];
report += section("Content Caderno reads differently", contentIssues.length === 0 ? "None.\n" : list(contentIssues, (x) => x));
report += section(
  "Case and Unicode differences",
  "Caderno's paths are case-sensitive and kept as written (no Unicode normalisation), while Obsidian on macOS and Windows treats names that differ only in case as the same file or folder, and LiveSync matches paths ignoring case.\n\n" +
    "Notes whose paths differ only in case:\n\n" +
    list(caseNoteGroups, (g) => g.map(code).join(", ")) +
    "\nFolders whose names differ only in case (Caderno creates one folder for each spelling):\n\n" +
    list(caseFolderGroups, (g) => g.map(code).join(", ")) +
    `\nPaths not in Unicode NFC (typed links in NFC may not match them): ${exported.filter((n) => n.notNfc).length} notes, ${notNfcFolders.length} folders.\n\n` +
    list(exported.filter((n) => n.notNfc), (n) => code(n.path)),
);
const skills = exported.filter((n) => n.skill);
const playbooks = exported.filter((n) => n.playbook);
report += section(
  "Notes that become skills or playbooks",
  "In Caderno, a note directly inside a folder named `Skills` is a skill (instructions the assistant follows), and a note named `Playbook` (case and accents ignored) is that folder's playbook. A top-level `Skills/<name>.md` with the name of a built-in skill replaces it.\n\n" +
    "Skills:\n\n" +
    list(skills, (n) => code(n.cadernoPath)) +
    "\nPlaybooks:\n\n" +
    list(playbooks, (n) => code(n.cadernoPath)),
);
const embedNotes = exported.filter((n) => n.embeds > 0);
report += section(
  "Embedded attachments",
  `Caderno holds no attachments, so embeds of images, PDFs and other files show as plain links that open nothing. ${embedNotes.length} notes embed ${embedNotes.reduce((s, n) => s + n.embeds, 0)} attachments.\n\n` +
    list(embedNotes, (n) => `${code(n.path)}: ${n.embeds}`),
);
report += section(
  "Files left out",
  "Only `.md` notes go to Caderno. These live files stay out of the zip.\n\n" +
    (hiddenSync.length === 0
      ? "The database holds no hidden files (`.obsidian/` and other names starting with `.`): LiveSync's hidden-file sync is off for this vault, so there are none to leave out.\n\n"
      : "") +
    Object.entries(leftOutByKind)
      .sort((a, b) => b[1] - a[1])
      .map(([k, c]) => `- ${md(k)}: ${c}`)
      .join("\n") +
    "\n\n" +
    list(
      [...manifest.leftOut].sort((a, b) => (a.path < b.path ? -1 : 1)),
      (f) => `${code(f.path)} (${md(f.kind)})`,
    ),
);
report += section(
  "Internal LiveSync documents",
  `Not files of the vault: ${chunkIds.length} chunks, ${designIds.length} design documents, ${hiddenSync.filter((h) => h.deleted).length} deleted hidden-file sync entries, ${internal.length} other internal documents${legacyEntries ? `, and ${legacyEntries} legacy-format note entries (exported)` : ""}.\n\n` +
    list(internal, (d) => `${code(d.id)} (${md(d.type)})`),
);
report += section(
  "Soft-deleted entries",
  "Deleted in Obsidian; LiveSync keeps their metadata. Not exported.\n\n" + list(softDeleted, (d) => code(d.path)),
);
report += section(
  "Size field mismatches",
  "Notes whose LiveSync `size` field differs from the bytes read (informative; the content comes from the chunks).\n\n" +
    list(sizeMismatch, (n) => `${code(n.path)}: size field ${n.sizeField}, read ${n.bytes.length}`),
);
report += section(
  "Read-only guard",
  `Every CouchDB request went through a local guard that forwards only GET, HEAD and POST to \`_all_docs\`, \`_bulk_get\`, \`_find\`, \`_changes\` and \`_revs_diff\`. Allowed: ${guard.stats.allowed}. Rejected: ${guard.stats.rejected}.\n\n` +
    list(Object.entries(guard.stats.allowedByKind), ([k, c]) => `${code(k)}: ${c}`) +
    (guard.stats.rejected ? "\nRejected requests:\n\n" + list(guard.stats.rejectedRequests, code) : ""),
);
report += section(
  "Caderno rules applied",
  "From Caderno's code: at most 5000 files and 50 MB (52,428,800 bytes) unpacked per zip, or the whole import stops before writing; a note above 256 KB (262,144 bytes) is skipped and named; files whose path has a name starting with `.` are left out; a note path cannot have an empty name, `.` or `..`, control characters, `[ ] | # ^`, a first name starting with `@`, or more than 512 characters with `.md`; names are trimmed. The import also follows the account's note limit and storage cap, stopping at the first note that does not fit.\n",
);
writeFileSync(reportFile, report);
console.log(`[export] report: ${reportFile}`);
console.log(
  `[export] done: ${exported.length} notes, ${folders.size} folders, ${parts.length} zip(s), ${manifest.leftOut.length} left out, ${oversized.length} over 256 KB, ${refused.length} refused, ${conflicted.length} conflicted, guard rejected ${guard.stats.rejected}`,
);
process.exit(readFailures.length > 0 || guard.stats.rejected > 0 ? 2 : 0);
