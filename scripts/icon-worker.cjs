// Electron helper for scripts/make-icon.mjs: resizes the brand logo master with Chromium's
// nativeImage resampler. Run as: electron scripts/icon-worker.cjs <master.png> <outDir>
const { app, nativeImage } = require('electron');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');

const [master, outDir] = process.argv.slice(2);
app.disableHardwareAcceleration();
app.whenReady().then(() => {
  const src = nativeImage.createFromPath(master);
  if (src.isEmpty()) { console.error('could not read logo:', master); app.exit(1); return; }
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
    const img = size === 512 ? src : src.resize({ width: size, height: size, quality: 'best' });
    writeFileSync(join(outDir, `icon-${size}.png`), img.toPNG());
  }
  app.exit(0);
});
