// The paired workbench renders the member's current code only while this
// dialog is visible. No image URLs, browser storage or download links.
export function setupTerminalCode(read: (memberId: string, signal: AbortSignal) => Promise<{code: string}>) {
  const dialog = document.querySelector<HTMLDialogElement>('[data-terminal-code-dialog]')!;
  const canvas = dialog.querySelector('canvas')!;
  const status = dialog.querySelector('p')!;
  const title = dialog.querySelector('strong')!;
  let request: AbortController | undefined;
  let timer: number | undefined;
  function clear() {
    request?.abort();
    request = undefined;
    window.clearTimeout(timer);
    canvas.width = 0;
    canvas.hidden = true;
    status.textContent = title.textContent = '';
  }
  function close() {
    clear();
    if (dialog.open) dialog.close();
  }
  async function show(member: { id: string; name: string }) {
    if (document.hidden || dialog.open) return;
    const controller = new AbortController();
    request = controller;
    title.textContent = member.name;
    status.textContent = '正在获取个人码…';
    dialog.showModal();
    timer = window.setTimeout(close, 30000);
    try {
      const [qr, result] = await Promise.all([import('qrcode'), read(member.id, controller.signal)]);
      if (controller.signal.aborted) return;
      const image = document.createElement('canvas');
      await qr.toCanvas(image, result.code, { scale: 12 });
      if (controller.signal.aborted || !dialog.open || document.hidden) return;
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d')!.drawImage(image, 0, 0);
      image.width = 0;
      canvas.hidden = false;
      status.textContent = '与实验室网页个人码相同。30 秒后或离开窗口时自动关闭。';
      window.clearTimeout(timer);
      timer = window.setTimeout(close, 30000);
    } catch (error) {
      if (!controller.signal.aborted) status.textContent = (error as Error).message || '无法获取个人码，请稍后重试。';
    }
  }
  dialog.addEventListener('close', () => { if (!dialog.open) clear(); });
  dialog.addEventListener('cancel', clear);
  dialog.querySelector('button')!.addEventListener('click', close);
  window.addEventListener('blur', close);
  window.addEventListener('pagehide', close);
  document.addEventListener('visibilitychange', () => { if (document.hidden) close(); });
  return { show, close };
}
