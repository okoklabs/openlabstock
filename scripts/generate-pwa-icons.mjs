import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';

// Use the same image engine as Astro, including for small Windows icon frames.
const sharp = createRequire(import.meta.resolve('astro'))('sharp');
const background = '#005545';
const focus = '#FFFFFF';
const side = '#43B093';
const center = '#FFFFFF';
const scan = '#99F3C7';
const root = new URL('../public/', import.meta.url);

async function render(size, maskable = false) {
  const small = size <= 24;
  const inset = small ? 0 : 2.5;
  const tile = maskable
    ? `<rect width="96" height="96" fill="${background}"/>`
    : `<rect x="${inset}" y="${inset}" width="${96 - 2 * inset}" height="${96 - 2 * inset}" rx="${small ? 21 : 22}" fill="${background}"/>`;
  // Mirror one bracket into four. Thicken strokes below 32px for the tray.
  const x = size <= 16 ? 9 : small ? 10 : 14;
  const y = small ? 15 : 18;
  const length = small ? 12 : 13;
  const radius = small ? 6 : 5;
  const brackets = ['', 'translate(96 0) scale(-1 1)', 'translate(0 96) scale(1 -1)', 'rotate(180 48 48)']
    .map(transform => `<path transform="${transform}" d="M${x + length} ${y} H${x + radius} Q${x} ${y} ${x} ${y + radius} V${y + length}"/>`).join('');
  const width = small ? 12 : 14.5;
  const grid = (small ? [36, 60] : [36.5, 59.5]).map(cy =>
    (small ? [30, 48, 66] : [29.5, 48, 66.5]).map(cx =>
      `<rect x="${cx - width / 2}" y="${cy - width / 2}" width="${width}" height="${width}" rx="${small ? 2 : 3.2}" fill="${cx === 48 ? center : side}"/>`
    ).join('')).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size * 4}" height="${size * 4}" viewBox="0 0 96 96">
    ${tile}
    <g transform="${maskable ? 'translate(12 12) scale(.75)' : ''}" stroke-linecap="round" stroke-linejoin="round">
      <g fill="none" stroke="${focus}" stroke-width="${small ? 6 : 4.3}">${brackets}</g>
      ${grid}
      <path d="M13 48H83" stroke="${scan}" stroke-width="${small ? 4 : 2.9}"/>
    </g>
  </svg>`;
  return sharp(Buffer.from(svg)).resize(size, size).png().toBuffer();
}

const images = [
  ["openlabstock-32-v2.png", 32],
  ["openlabstock-180-v2.png", 180],
  ["openlabstock-192-v2.png", 192],
  ["openlabstock-512-v2.png", 512],
  ["openlabstock-maskable-512-v2.png", 512, true],
];
for (const [name, size, maskable] of images) {
  const png = await render(size, maskable);
  await writeFile(new URL('icons/' + name, root), png);
  if (size === 512 && !maskable) {
    await writeFile(new URL('../openlabstock-landing/assets/openlabstock-icon.png', root), png);
  }
}

// ICO directory followed by one PNG per display size. A byte value of 0 means 256px.
const sizes = [16, 20, 24, 32, 40, 48, 64, 256];
const frames = await Promise.all(sizes.map(size => render(size)));
const directory = Buffer.alloc(6 + sizes.length * 16);
directory.writeUInt16LE(1, 2);
directory.writeUInt16LE(sizes.length, 4);
let offset = directory.length;
for (const [i, frame] of frames.entries()) {
  const pos = 6 + i * 16;
  directory[pos] = directory[pos + 1] = sizes[i] % 256;
  directory.writeUInt16LE(1, pos + 4);
  directory.writeUInt16LE(32, pos + 6);
  directory.writeUInt32LE(frame.length, pos + 8);
  directory.writeUInt32LE(offset, pos + 12);
  offset += frame.length;
}
await writeFile(new URL('favicon.ico', root), Buffer.concat([directory, ...frames]));
