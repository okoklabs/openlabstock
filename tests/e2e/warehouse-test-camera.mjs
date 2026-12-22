import QRCode from 'qrcode';

export async function installTestCamera(page) {
  // Real decoder and browser video pipeline, with a canvas standing in for the physical camera.
  await page.addInitScript(() => {
    const camera = {
      tracks: [], defer: false,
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
      camera.canvas.width = camera.canvas.height = 480;
      camera.image = null;
      const stream = camera.canvas.captureStream(15);
      camera.tracks.push(...stream.getTracks());
      const ctx = camera.canvas.getContext('2d');
      const track = stream.getVideoTracks()[0];
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 480, 480);
      const frames = setInterval(() => {
        if (track.readyState === 'ended') clearInterval(frames);
        else if (camera.image) ctx.drawImage(camera.image, 0, 0, 480, 480);
      }, 70);
      if (camera.defer) await new Promise((resolve) => { camera.grant = resolve; });
      return stream;
    } });
  });
  return {
    lastTrack: () => page.evaluate(() => window.warehouseTestCamera.tracks.at(-1)?.readyState),
    show: async (value) => page.evaluate((url) => window.warehouseTestCamera.show(url), await QRCode.toDataURL(value, { width: 480 })),
  };
}
