// Packs extension/unpacked into a signed CRX3 (extension/dist/saral-capture.crx) plus the
// key-derived extension id (extension/dist/extension-id.txt). The RSA key lives in
// extension/key.pem and is generated once — keep it, because Chrome identifies updates by the
// key-derived id. No external tooling: ZIP + CRX3 are written directly.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { join, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = join(root, 'extension', 'unpacked');
const keyPath = join(root, 'extension', 'key.pem');
const distDir = join(root, 'extension', 'dist');
if (!existsSync(srcDir)) { console.error('extension/unpacked missing — run npm run extension first'); process.exit(1); }
mkdirSync(distDir, { recursive: true });
if (!existsSync(keyPath)) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  console.log('generated extension/key.pem');
}
const privateKey = createPrivateKey(readFileSync(keyPath, 'utf8'));
const publicDer = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
const crxId = createHash('sha256').update(publicDer).digest().subarray(0, 16);
const extId = [...crxId.toString('hex')].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');

// ---- minimal ZIP writer (deflate method 8) ----
const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function walk(dir, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else out.push({ full, name: relative(srcDir, full).split(sep).join('/') });
  }
  return out;
}
function buildZip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = readFileSync(f.full);
    const comp = deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10); local.writeUInt16LE(0, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(comp.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, name, comp);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12); central.writeUInt16LE(0, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(comp.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + comp.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

// ---- CRX3 ----
function varint(n) { const out = []; while (n > 127) { out.push((n & 0x7f) | 0x80); n = Math.floor(n / 128); } out.push(n); return Buffer.from(out); }
function field(num, payload) { return Buffer.concat([varint((num << 3) | 2), varint(payload.length), payload]); }

const zip = buildZip(walk(srcDir));
const signedHeaderData = field(1, crxId); // SignedData { crx_id }
const prefix = Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'binary'), (() => { const b = Buffer.alloc(4); b.writeUInt32LE(signedHeaderData.length); return b; })(), signedHeaderData]);
const signature = sign('sha256', Buffer.concat([prefix, zip]), privateKey);
const proof = Buffer.concat([field(1, publicDer), field(2, signature)]);
const header = Buffer.concat([field(2, proof), field(10000, signedHeaderData)]);
const head = Buffer.alloc(12);
head.write('Cr24', 0, 'binary'); head.writeUInt32LE(3, 4); head.writeUInt32LE(header.length, 8);
const crx = Buffer.concat([head, header, zip]);
writeFileSync(join(distDir, 'saral-capture.crx'), crx);
const manifest = JSON.parse(readFileSync(join(srcDir, 'manifest.json'), 'utf8'));
writeFileSync(join(distDir, 'extension-id.txt'), extId + '\n');
writeFileSync(join(distDir, 'meta.json'), JSON.stringify({ id: extId, version: manifest.version, crx: 'saral-capture.crx', bytes: crx.length }, null, 2) + '\n');
console.log(`crx built: id=${extId} version=${manifest.version} bytes=${crx.length}`);
