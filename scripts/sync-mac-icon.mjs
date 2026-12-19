import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const projectRoot = process.cwd();
const srcPng = path.join(projectRoot, 'build/icon.png');
const outIcns = path.join(projectRoot, 'build/icon.icns');
const devElectronApp = path.join(projectRoot, 'node_modules/electron/dist/Electron.app');
const devElectronIcns = path.join(devElectronApp, 'Contents/Resources/electron.icns');

// Standard modern macOS ICNS PNG chunk types (16px to 1024px Retina)
const ICNS_ENTRIES = [
  { type: 'icp4', size: 16 },
  { type: 'ic11', size: 32 },
  { type: 'icp5', size: 32 },
  { type: 'ic12', size: 64 },
  { type: 'ic07', size: 128 },
  { type: 'ic13', size: 256 },
  { type: 'ic08', size: 256 },
  { type: 'ic14', size: 512 },
  { type: 'ic09', size: 512 },
  { type: 'ic10', size: 1024 }
];

async function buildIcnsBuffer(pngFilePath) {
  const resizedCache = new Map();
  const chunks = [];

  for (const entry of ICNS_ENTRIES) {
    let pngBuf = resizedCache.get(entry.size);
    if (!pngBuf) {
      pngBuf = await sharp(pngFilePath)
        .resize(entry.size, entry.size, { fit: 'cover' })
        .ensureAlpha()
        .png()
        .toBuffer();
      resizedCache.set(entry.size, pngBuf);
    }

    const header = Buffer.alloc(8);
    header.write(entry.type, 0, 4, 'ascii');
    header.writeUInt32BE(8 + pngBuf.length, 4);
    chunks.push(header, pngBuf);
  }

  const body = Buffer.concat(chunks);
  const fileHeader = Buffer.alloc(8);
  fileHeader.write('icns', 0, 4, 'ascii');
  fileHeader.writeUInt32BE(8 + body.length, 4);
  return Buffer.concat([fileHeader, body]);
}

async function main() {
  if (process.platform !== 'darwin') {
    console.log('Skipping macOS icon sync on non-macOS platform.');
    return;
  }

  if (!fs.existsSync(srcPng)) {
    throw new Error(`Source icon not found: ${srcPng}`);
  }

  const icnsBuf = await buildIcnsBuffer(srcPng);
  fs.mkdirSync(path.dirname(outIcns), { recursive: true });
  fs.writeFileSync(outIcns, icnsBuf);
  console.log(`Generated macOS icon bundle: ${outIcns} (${icnsBuf.length} bytes)`);

  if (fs.existsSync(devElectronIcns)) {
    fs.copyFileSync(outIcns, devElectronIcns);
    const now = new Date();
    fs.utimesSync(devElectronApp, now, now);
    console.log(`Synced icon to dev Electron.app: ${devElectronIcns}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
