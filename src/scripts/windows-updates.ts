type Release = { tag: string; available: boolean; preview: boolean };
type Cached = { at: number; version: string; release: Release };
const key = 'openlabstock.windows.daily-check';
const cacheKey = key + '.result';
const day = 86400000;

function valid(result: Release) {
  return typeof result?.tag === 'string' && /^\d{8}-r[1-9]\d*$/.test(result.tag)
    && typeof result.available === 'boolean' && typeof result.preview === 'boolean';
}

// Preferences belong to this browser. Never start network access by default.
export function windowsUpdates(panel: HTMLElement, request: () => Promise<Release>,
  current: () => string | undefined, notify: (message: string) => void) {
  const button = panel.querySelector<HTMLButtonElement>('[data-update-check]')!;
  const automatic = panel.querySelector<HTMLInputElement>('[data-update-auto]')!;
  const message = panel.querySelector<HTMLElement>('[data-update-message]')!;
  const link = panel.querySelector<HTMLAnchorElement>('[data-update-link]')!;
  const setup = panel.querySelector<HTMLAnchorElement>('[data-update-setup]')!;
  let retryAfter = 0;

  function show(result: Release) {
    message.textContent = result.available
      ? '发现' + (result.preview ? '预览版 ' : '新版 ') + result.tag + '。请先在数据管理中下载备份，再退出旧版并安装。'
      : '当前没有更新的 Windows 版本。';
    link.hidden = setup.hidden = !result.available;
    if (result.available) {
      const base = 'https://github.com/okoklabs/openlabstock/releases/';
      link.href = base + 'tag/' + result.tag;
      setup.href = base + 'download/' + result.tag + '/OpenLabStock-Setup-windows-x64-' + result.tag + '.exe';
    }
  }

  function enabled() {
    try { return localStorage.getItem(key) === '1'; } catch { return false; }
  }

  async function check(background: boolean) {
    const version = current();
    if (!version || button.disabled) return;
    if (background) {
      if (!enabled() || document.hidden || Date.now() < retryAfter) return;
      try {
        const cache: Cached = JSON.parse(localStorage.getItem(cacheKey) || 'null');
        const age = Date.now() - cache?.at;
        if (age >= 0 && age < day && cache.version === version && valid(cache.release)) {
          show(cache.release);
          return;
        }
      } catch { /* Check again if a stored result is incomplete. */ }
    }
    button.disabled = true;
    link.hidden = setup.hidden = true;
    message.textContent = '正在检查 GitHub 发行版本…';
    try {
      const result = await request();
      if (current() !== version || (background && !enabled())) return;
      if (!valid(result)) throw new Error();
      show(result);
      if (enabled()) {
        retryAfter = Date.now() + day;
        try { localStorage.setItem(cacheKey, JSON.stringify({ at: Date.now(), version, release: result })); }
        catch { /* Keep this session's schedule. */ }
      }
      if (background && result.available) notify('Windows 版有更新，请在系统状态中查看。');
    } catch {
      retryAfter = Date.now() + 3600000;
      message.textContent = '无法确认最新版本，请联网后重试。本机登记不受影响。';
    } finally { button.disabled = false; }
  }

  button.addEventListener('click', () => { void check(false); });
  automatic.checked = enabled();
  automatic.addEventListener('change', () => {
    try {
      if (automatic.checked) localStorage.setItem(key, '1');
      else {
        localStorage.removeItem(key);
        localStorage.removeItem(cacheKey);
        message.textContent = '已关闭自动检查，可随时手动检查更新。';
        link.hidden = setup.hidden = true;
      }
      retryAfter = 0;
      if (automatic.checked) void check(true);
    } catch {
      automatic.checked = enabled();
      message.textContent = '浏览器无法保存设置，请手动检查更新。';
    }
  });
  const schedule = () => { automatic.checked = enabled(); void check(true); };
  window.setInterval(schedule, 3600000);
  document.addEventListener('visibilitychange', schedule);
  return schedule;
}
