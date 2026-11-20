// Dependency-free check of the storage-folder sync in bunken.html.
//
// Syncing used to rewrite every PDF and supplemental file on each sync, so it got slower as the
// library grew. This test runs the real sync code against an in-memory folder and checks that
// unchanged attachments are skipped and changed or missing ones are written.
//
//   node tests/sync-smoke.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../bunken.html', import.meta.url), 'utf8');
const slice = (start, end) => {
  const from = html.indexOf(start);
  const to = html.indexOf(end, from);
  assert.notEqual(from, -1, `missing marker: ${start}`);
  assert.notEqual(to, -1, `missing marker: ${end}`);
  return html.slice(from, to);
};

// ---- in-memory File System Access API ----------------------------------------------------
let clock = 1;
const writes = [];
let jsonReads = 0;
function makeDir(path = '') {
  const files = new Map();
  const dirs = new Map();
  return {
    name: path || 'root', files, dirs,
    async getDirectoryHandle(name, { create = false } = {}) {
      if (!dirs.has(name)) {
        if (!create) throw Object.assign(new Error('NotFound'), { name: 'NotFoundError' });
        dirs.set(name, makeDir(path ? `${path}/${name}` : name));
      }
      return dirs.get(name);
    },
    async getFileHandle(name, { create = false } = {}) {
      if (!files.has(name) && !create) throw Object.assign(new Error('NotFound'), { name: 'NotFoundError' });
      const rel = path ? `${path}/${name}` : name;
      return {
        async getFile() {
          const f = files.get(name);
          if (!f) throw new Error('NotFound');
          return {
            size: f.data.length, lastModified: f.mtime,
            async text() { if (name === 'bunken-library.json') jsonReads++; return f.data.toString('utf8'); }
          };
        },
        async createWritable() {
          const chunks = [];
          return {
            async write(blob) { chunks.push(Buffer.from(await blob.arrayBuffer())); },
            async close() { files.set(name, { data: Buffer.concat(chunks), mtime: clock++ }); writes.push(rel); }
          };
        }
      };
    },
    async removeEntry(name) { files.delete(name); }
  };
}

// ---- IndexedDB / app stubs --------------------------------------------------------------
const pdfStore = new Map();
const materialStore = new Map();
const settings = new Map();
const putRec = (store, id, text, updatedAt = 'v1') =>
  store.set(id, { id, name: `${id}.pdf`, type: 'application/pdf', updatedAt, blob: new Blob([text]) });

const context = vm.createContext({
  console, Blob, structuredClone,
  window: {},
  document: { getElementById: () => null },
  S: { papers: [], collections: [] },
  t: key => key,
  toast: () => {},
  render: () => {},
  renderSidebar: () => {},
  save: () => {},
  confirm: () => true,
  normalizePaper: p => ({ supplementalFiles: [], authors: [], tags: [], collections: [], ...p }),
  normalizeCollection: c => c,
  ensureFolderPermission: async () => true,
  getPdfBlob: async id => pdfStore.get(id) || null,
  getMaterialBlob: async id => materialStore.get(id) || null,
  getSetting: async key => (settings.has(key) ? structuredClone(settings.get(key)) : undefined),
  putSetting: async (key, value) => { settings.set(key, structuredClone(value)); },
  deleteSetting: async key => { settings.delete(key); },
  getFileExtension: () => 'pdf',
  buildStoredFileName: (paper, { kind = 'pdf', slot = 1 } = {}) => `${paper.id}${kind === 'supplement' ? `_S${slot}` : ''}.pdf`,
  dedupeFileName: (name, used) => { used.add(name); return name; },
  setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {}
});

vm.runInContext([
  slice('let STORAGE_STATE = {', '// Modal working state'),
  slice('function canonicalizeLibraryData(data) {', '/* ============================================================\n   HELPERS')
].join('\n'), context);

const root = makeDir();
context.STORAGE_HANDLE = root;
vm.runInContext('STORAGE_STATE.folderHandle = STORAGE_HANDLE; STORAGE_STATE.realtimeSync = false;', context);
const sync = () => vm.runInContext('syncAllDataToChosenFolder(false)', context);
const attachmentWrites = () => writes.filter(p => p !== 'bunken-library.json').sort();

const papers = ['a', 'b', 'c'].map(id => ({ id, title: id, hasPdf: true, pdfId: id, supplementalFiles: [] }));
papers[0].supplementalFiles = [{ id: 'a-s1', slot: 1 }];
context.S.papers = papers;
['a', 'b', 'c'].forEach(id => putRec(pdfStore, id, `pdf ${id}`));
putRec(materialStore, 'a-s1', 'supplement a');

// 1. first sync writes everything
assert.equal(await sync(), true);
assert.deepEqual(attachmentWrites(), ['pdfs/a.pdf', 'pdfs/b.pdf', 'pdfs/c.pdf', 'supplementals/a_S1.pdf']);
assert.equal(root.dirs.get('pdfs').files.get('b.pdf').data.toString(), 'pdf b');

// 2. nothing changed: only bunken-library.json is written
writes.length = 0;
assert.equal(await sync(), true);
assert.deepEqual(attachmentWrites(), []);
assert.ok(writes.includes('bunken-library.json'));

// 3. a replaced PDF (new updatedAt) is rewritten, even with the same size
writes.length = 0;
putRec(pdfStore, 'b', 'pdf B', 'v2');
await sync();
assert.deepEqual(attachmentWrites(), ['pdfs/b.pdf']);
assert.equal(root.dirs.get('pdfs').files.get('b.pdf').data.toString(), 'pdf B');

// 4. a file deleted from the folder is written again
writes.length = 0;
root.dirs.get('pdfs').files.delete('c.pdf');
await sync();
assert.deepEqual(attachmentWrites(), ['pdfs/c.pdf']);

// 5. a renamed attachment is written under its new name and the old file is removed
writes.length = 0;
vm.runInContext("buildStoredFileName = (paper, o = {}) => paper.id === 'a' && o.kind !== 'supplement' ? 'a-renamed.pdf' : `${paper.id}${o.kind === 'supplement' ? `_S${o.slot}` : ''}.pdf`", context);
await sync();
assert.deepEqual(attachmentWrites(), ['pdfs/a-renamed.pdf']);
assert.ok(!root.dirs.get('pdfs').files.has('a.pdf'));

// 6. right after loading from a folder there is no file state: same-size files are kept as they are
writes.length = 0;
settings.delete('syncedFileState');
putRec(pdfStore, 'b', 'pdf B', 'reimported');
await sync();
assert.deepEqual(attachmentWrites(), []);

// 7. the remote watcher does not re-read an unchanged bunken-library.json
await vm.runInContext('refreshRemoteDiff()', context);
const readsBefore = jsonReads;
await vm.runInContext('refreshRemoteDiff()', context);
await vm.runInContext('refreshRemoteDiff()', context);
assert.equal(jsonReads, readsBefore);
// ...but does once another device changes it
const lib = root.files.get('bunken-library.json');
const other = JSON.parse(lib.data.toString());
other.papers.push({ id: 'd', title: 'd', supplementalFiles: [] });
root.files.set('bunken-library.json', { data: Buffer.from(JSON.stringify(other)), mtime: clock++ });
const diff = await vm.runInContext('refreshRemoteDiff()', context);
assert.equal(jsonReads, readsBefore + 1);
assert.equal(diff.added, 1);
// and a sync now refuses to overwrite it
writes.length = 0;
assert.equal(await sync(), false);
assert.deepEqual(writes, []);

console.log('Sync smoke tests passed');
