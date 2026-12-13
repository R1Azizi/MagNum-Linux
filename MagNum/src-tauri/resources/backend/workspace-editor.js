'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const limit = 2 * 1024 * 1024;
const images = { '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.webp': 'webp', '.gif': 'gif' };

function target(root, name, missingParents = false) {
  if (typeof name !== 'string' || name.length > 4096 || /[\\:\x00-\x1f]/.test(name) ||
      name.split('/').some(part => !part || part === '.' || part === '..')) throw Error('Invalid workspace path');
  let file = root;
  const destination = path.join(root, name);
  if (!fs.lstatSync(root).isDirectory()) throw Error('Invalid workspace root');
  for (const part of name.split('/')) {
    file = path.join(file, part);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink()) throw Error('Symbolic links are not editable');
    if (file !== destination && !stat?.isDirectory() && !(missingParents && !stat)) {
      throw Error('Invalid parent directory');
    }
  }
  return file;
}

function stamp(stat) {
  return [stat.dev, stat.ino, stat.ctimeNs, stat.size].join('/');
}

function revisionFor(stamp, content) {
  return createHash('sha256').update(stamp).update(content).digest('hex');
}

function checkText(content) {
  if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content) > limit) {
    throw Error('Expected UTF-8 text up to 2 MiB');
  }
}

// Include identity and change time so replacing a path with identical text
// also invalidates a pending save or a historical creation receipt.
function snapshot(file) {
  const stat = fs.lstatSync(file, { bigint: true });
  const initial = stamp(stat);
  if (stat.isDirectory()) return { revision: initial, isDir: true };
  if (!stat.isFile() || stat.size > limit) throw Error('Expected a regular file up to 2 MiB');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const bytes = Buffer.alloc(Number(stat.size));
    if (stamp(fs.fstatSync(fd, { bigint: true })) !== initial ||
        fs.readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
        stamp(fs.lstatSync(file, { bigint: true })) !== initial) throw Error('File changed while reading');
    const revision = revisionFor(initial, bytes);
    const content = bytes.toString('utf8');
    const image = images[path.extname(file).toLowerCase()];
    if (image) return { revision, imageDataUrl: 'data:image/' + image + ';base64,' + bytes.toString('base64') };
    if (content.includes('\0') || !Buffer.from(content).equals(bytes)) return { revision, isBinary: true };
    return { revision, content };
  } finally { fs.closeSync(fd); }
}

function createExclusive(root, name, content, missingParents = false) {
  checkText(content);
  const file = target(root, name, missingParents);
  if (missingParents) fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), '.magnum-create-' + randomUUID());
  const fd = fs.openSync(temp, 'wx');
  try {
    try {
      fs.writeFileSync(fd, content);
      fs.fsyncSync(fd);
      fs.linkSync(temp, target(root, name));
    } finally {
      fs.rmSync(temp, { force: true });
    }
    return stamp(fs.fstatSync(fd, { bigint: true }));
  } finally { fs.closeSync(fd); }
}

function expected(file, revision) {
  const state = snapshot(file);
  if (!revision || state.revision !== revision) throw Error('File changed on disk. Reload before continuing.');
  return state;
}

function operate(root, data) {
  const { action, filename, revision, content } = data;
  const file = target(root, filename);
  if (action === 'read_file') return snapshot(file);
  if (action === 'create_workspace_item') {
    if (data.isDir === true) fs.mkdirSync(file);
    else createExclusive(root, filename, content ?? '');
    return {};
  }
  const state = expected(file, revision);
  if (action === 'delete_workspace_item') {
    // Never recursively delete an unreviewed subtree.
    if (state.isDir && data.creation) throw Error('Creation is no longer a regular file');
    if (state.isDir) fs.rmdirSync(file);
    else fs.unlinkSync(file);
    return {};
  }
  if (action === 'rename_workspace_item') {
    const destination = target(root, data.newPath);
    if (fs.existsSync(destination)) throw Error('Destination already exists');
    fs.renameSync(file, destination);
    return { newPath: data.newPath };
  }
  if (action !== 'save_file' || state.content === undefined) throw Error('Not an editable text file');
  checkText(content);
  const temp = path.join(path.dirname(file), '.magnum-save-' + randomUUID());
  const fd = fs.openSync(temp, 'wx', fs.statSync(file).mode & 0o777);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    expected(target(root, filename), revision);
    fs.renameSync(temp, file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
  }
  return { revision: snapshot(file).revision };
}

module.exports = { operate, target, checkText, createExclusive, revisionFor };
