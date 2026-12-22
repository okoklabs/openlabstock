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

  return () => {
    const now = performance.now();
    const { videoWidth, videoHeight } = video;
    if (!videoWidth || !videoHeight || now < nextAttempt) return '';
    nextAttempt = now + 650;
    const variant = turn++ % 6;
    const angle = Math.floor(variant / 2);
    const sampling = variant % 2 === 0 ? 1 : 0.5;
    const frameWidth = Math.max(1, Math.round(videoWidth * sampling));
    const frameHeight = Math.max(1, Math.round(videoHeight * sampling));
    canvas ??= document.createElement('canvas');
    const width = angle === 0 ? frameWidth : frameHeight;
    const height = angle === 0 ? frameHeight : frameWidth;
    if (canvas.width !== width) canvas.width = width;
    if (canvas.height !== height) canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) return '';
    try {
      if (angle === 0) context.setTransform(-1, 0, 0, -1, width, height);
      else if (angle === 1) context.setTransform(0, 1, -1, 0, width, 0);
      else context.setTransform(0, -1, 1, 0, 0, height);
      context.imageSmoothingEnabled = false;
      context.drawImage(video, 0, 0, frameWidth, frameHeight);
      return reader.decodeFromCanvas(canvas).getText();
    } catch {
      return '';
    }
  };
}
