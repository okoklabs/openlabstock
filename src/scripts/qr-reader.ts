let readerModule: Promise<typeof import('@zxing/browser')> | undefined;

// Both registration surfaces use the same on-demand, locally served decoder.
export function loadZxing() {
  return readerModule ??= import('@zxing/browser').catch((error: unknown) => {
    readerModule = undefined;
    throw error;
  });
}
