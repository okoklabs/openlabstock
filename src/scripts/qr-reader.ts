import type { BrowserQRCodeReader } from '@zxing/browser';

let readerModule: Promise<typeof import('@zxing/browser')> | undefined;

// Only flip the preview. Both decoders always read the untouched video frames.
export function cameraPreview(video: HTMLVideoElement, toggle: HTMLButtonElement, isTerminal = () => false) {
  const choices = new Map<string, boolean>();
  const phone = window.matchMedia('(max-width: 760px), (pointer: coarse) and (max-height: 760px)');
  function fit() {
    if (!video.videoWidth || !video.videoHeight) return;
    video.parentElement?.style.setProperty('--camera-ratio', String(video.videoWidth / video.videoHeight));
  }
  video.addEventListener('resize', fit);
  function mirror(enabled: boolean) {
    video.style.transform = enabled ? 'scaleX(-1)' : '';
    toggle.setAttribute('aria-pressed', String(enabled));
    toggle.textContent = enabled ? '镜像已开' : '镜像已关';
  }
  function configure() {
    toggle.hidden = phone.matches;
    toggle.onclick = null;
    if (phone.matches) return mirror(false);
    const stream = video.srcObject as MediaStream | null;
    const { facingMode, deviceId } = stream?.getVideoTracks()[0]?.getSettings() ?? {};
    const key = deviceId || facingMode || 'default';
    let enabled = choices.get(key) ?? (isTerminal() || facingMode === 'user'
      || (!facingMode && window.matchMedia('(pointer: fine)').matches));
    mirror(enabled);
    toggle.onclick = () => {
      enabled = !enabled;
      choices.set(key, enabled);
      mirror(enabled);
    };
  }
  return {
    start() {
      fit();
      configure();
      phone.addEventListener('change', configure);
    },
    stop() {
      phone.removeEventListener('change', configure);
      toggle.hidden = true;
      toggle.onclick = null;
      video.style.transform = '';
    },
  };
}

// Both registration surfaces use the same on-demand, locally served decoder.
export function loadZxing() {
  return readerModule ??= import('@zxing/browser').catch((error: unknown) => {
    readerModule = undefined;
    throw error;
  });
}

export async function readQrImage(dataUrl: string) {
  const { BrowserQRCodeReader } = await loadZxing();
  const reader = new BrowserQRCodeReader();
  const image = new Image();
  image.src = dataUrl;
  await image.decode();
  try {
    return (await reader.decodeFromImageElement(image)).getText();
  } catch (error) {
    // Printed labels can land on a pixel grid that hides a finder pattern.
    const canvas = document.createElement('canvas');
    const { naturalWidth: width, naturalHeight: height } = image;
    const scale = Math.min(0.75, 1600 / Math.max(width, height));
    const text = readQrVariant(reader, canvas, image, width, height, 0, scale)
      || readQrVariant(reader, canvas, image, width, height, 15, scale);
    if (!text) throw error;
    return text;
  }
}

type CanvasReader = Pick<BrowserQRCodeReader, 'decodeFromCanvas'>;

function readQrVariant(reader: CanvasReader, canvas: HTMLCanvasElement, source: HTMLVideoElement | HTMLImageElement,
  sourceWidth: number, sourceHeight: number, degrees: number, sampling: number) {
  const radians = degrees * Math.PI / 180;
  const frameWidth = Math.max(1, Math.round(sourceWidth * sampling));
  const frameHeight = Math.max(1, Math.round(sourceHeight * sampling));
  const cos = Math.abs(Math.cos(radians));
  const sin = Math.abs(Math.sin(radians));
  const width = Math.round(frameWidth * cos + frameHeight * sin);
  const height = Math.round(frameHeight * cos + frameWidth * sin);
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
    context.imageSmoothingEnabled = source instanceof HTMLImageElement;
    context.drawImage(source, 0, 0, frameWidth, frameHeight);
    return reader.decodeFromCanvas(canvas).getText();
  } catch {
    return '';
  }
}

// The finder can miss valid labels in a particular orientation or at an exact
// pixel scale. Retry one alternate sampling of the live frame per interval.
export function createQrFrameRetry(reader: CanvasReader, video: HTMLVideoElement) {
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
    canvas ??= document.createElement('canvas');
    return readQrVariant(reader, canvas, video, videoWidth, videoHeight, degrees, sampling);
  };
}
