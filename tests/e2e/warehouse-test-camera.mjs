import QRCode from 'qrcode';

export async function scanTestLabel(page, value, phone) {
  if (phone) {
    const buffer = await QRCode.toBuffer(value, { width: 400, margin: 4 });
    await page.locator('[data-scanner-image]').setInputFiles({ name: 'item.png', mimeType: 'image/png', buffer });
    return;
  }
  const code = page.locator('#scanner-code');
  await code.fill(value);
  await code.press('Enter');
}

export async function installTestCamera(page) {
  // Real decoder and browser video pipeline, with a canvas standing in for the physical camera.
  await page.addInitScript(() => {
    const camera = {
      tracks: [], defer: false, width: 480, height: 480,
      async show(url) {
        const image = new Image();
        image.src = url;
        await image.decode();
        camera.image = image;
      },
    };
    window.warehouseTestCamera = camera;
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { value: async ({ audio }) => {
      if (audio !== false) throw new Error('Camera should not request microphone');
      camera.canvas = document.createElement('canvas');
      const { width, height } = camera;
      camera.canvas.width = width;
      camera.canvas.height = height;
      camera.image = null;
      const stream = camera.canvas.captureStream(15);
      camera.tracks.push(...stream.getTracks());
      const ctx = camera.canvas.getContext('2d');
      const track = stream.getVideoTracks()[0];
      if (camera.facingMode) {
        const settings = track.getSettings();
        track.getSettings = () => ({ ...settings, facingMode: camera.facingMode });
      }
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, width, height);
      const frames = setInterval(() => {
        if (track.readyState === 'ended') clearInterval(frames);
        else if (camera.image) ctx.drawImage(camera.image, (width - 480) / 2, (height - 480) / 2, 480, 480);
      }, 70);
      if (camera.defer) await new Promise((resolve) => { camera.grant = resolve; });
      return stream;
    } });
  });
  return {
    setSize: (width, height, facingMode) => page.evaluate((size) => { Object.assign(window.warehouseTestCamera, size); }, { width, height, facingMode }),
    lastTrack: () => page.evaluate(() => window.warehouseTestCamera.tracks.at(-1)?.readyState),
    show: async (value) => page.evaluate((url) => window.warehouseTestCamera.show(url), await QRCode.toDataURL(value, { width: 480 })),
  };
}
