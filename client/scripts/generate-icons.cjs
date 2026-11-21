const sharp = require('sharp');
const fs    = require('fs');
const path  = require('path');

const src    = path.join(__dirname, '../public/icon.svg');
const outDir = path.join(__dirname, '../public/icons');

fs.mkdirSync(outDir, { recursive: true });

const sizes = [72, 96, 128, 144, 152, 180, 192, 384, 512];

Promise.all(
  sizes.map(size =>
    sharp(fs.readFileSync(src))
      .resize(size, size)
      .png()
      .toFile(path.join(outDir, `icon-${size}x${size}.png`))
      .then(() => console.log(`  ✓ ${size}x${size}`))
  )
).then(() => console.log('Icons generated.')).catch(console.error);
