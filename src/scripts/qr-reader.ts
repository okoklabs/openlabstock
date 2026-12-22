import type { BrowserQRCodeReader } from '@zxing/browser';

let readerModule: Promise<typeof import('@zxing/browser')> | undefined;

// Both registration surfaces use the same on-demand, locally served decoder.
export function loadZxing() {
  return readerModule ??= import('@zxing/browser').catch((error: unknown) => {
    readerModule = undefined;
    throw error;
  });
}

// The finder can miss valid labels in a particular orientation or at an exact
// pixel scale. Retry one alternate sampling of the live frame per interval.
export function createQrFrameRetry(reader: Pick<BrowserQRCodeReader, 'decodeFromCanvas'>, video: HTMLVideoElement) {
  let canvas: HTMLCanvasElement | undefined;
  let nextAttempt = 0;
  let turn = 0;
  const variants = [[15, 0.75], [180, 1], [90, 0.5], [90, 1], [-15, 0.75], [180, 0.5], [-90, 1], [-90, 0.5]];

  return () => {
    const now = performance.now();
    const { videoWidth, videoHeight } = video;
    if (!videoWidth || !videoHeight || now < nextAttempt) return '';
    nextAttempt = now + 650;
    // Some patterns fool the finder along both axes even after a quarter turn.
    // Change its scan lines early and keep just one extra decode per interval.
    const [degrees, sampling] = variants[turn++ % variants.length];
    const radians = degrees * Math.PI / 180;
    const frameWidth = Math.max(1, Math.round(videoWidth * sampling));
    const frameHeight = Math.max(1, Math.round(videoHeight * sampling));
    const cos = Math.abs(Math.cos(radians));
    const sin = Math.abs(Math.sin(radians));
    const width = Math.round(frameWidth * cos + frameHeight * sin);
    const height = Math.round(frameHeight * cos + frameWidth * sin);
    canvas ??= document.createElement('canvas');
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return '';
    try {
      context.resetTransform();
      if (degrees % 90) {
        context.fillStyle = '#fff';
        context.fillRect(0, 0, width, height);
      }
      context.translate(width / 2, height / 2);
      context.rotate(radians);
      context.translate(-frameWidth / 2, -frameHeight / 2);
      context.imageSmoothingEnabled = false;
      context.drawImage(video, 0, 0, frameWidth, frameHeight);
      return reader.decodeFromCanvas(canvas).getText();
    } catch {
      return '';
    }
  };
}
