import { $, $$, escapeHtml as esc } from './ui';

type Stamp = { id: string; name: string; at: string };
type Status = 'active' | 'paused' | 'retired';
type Entry = Stamp & { action: string; state?: Status; previous?: Status; location?: string; reason?: string; from?: string; photo?: string };
type Item = {
  id: string; code: string; name: string; state: Status; reason: string; location: string; home: string;
  note: string; located: Stamp; edited?: Stamp; changed?: Stamp; version: number;
  thumbnail?: string; photo?: string; history?: Entry[];
};
type Access = { writable: boolean; admin: boolean };
type Page = Access & { items: Item[]; more: boolean };
type Props = {
  api: <T>(url: string, options?: RequestInit) => Promise<T>; paired: () => boolean;
  open: (dialog: HTMLElement, focus?: HTMLElement | null) => void;
  close: () => void; toast: (text: string) => void; uuid: () => string;
};
const statuses = { active: '在用', paused: '停用', retired: '已报废' };
const labels = [['thermometer', /测温|温度/], ['scale', /天平|电子秤/], ['microscope', /显微镜/],
  ['camera', /相机|摄像|镜头/], ['ruler', /卡尺|量尺/], ['tool', /扳手|工具/]] as const;
const imagePrefix = 'data:image/jpeg;base64,';
const time = (stamp: Stamp) => esc(stamp.name) + ' · ' + new Date(stamp.at).toLocaleString('zh-CN',
  { year: new Date(stamp.at).getFullYear() === new Date().getFullYear() ? undefined : 'numeric',
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

// Redraw once to normalize orientation and omit camera metadata, including location.
async function photoPair(file: File) {
  if (!file.type.startsWith('image/') || file.type.includes('svg') || file.size > 20 * 1024 * 1024) {
    throw new Error('请选择 20 MB 以内的实物照片。');
  }
  const img = new Image();
  try {
    img.src = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(new Error('照片无法读取，请重新选择。'));
      reader.readAsDataURL(file);
    });
    await img.decode().catch(() => { throw new Error('看不清这张照片，请换一张 JPG 或 PNG。'); });
    const resize = (size: number, max: number) => {
      const c = document.createElement('canvas');
      for (let i = 0; i < 5; i++) {
        const scale = Math.min(1, size / Math.max(img.naturalWidth, img.naturalHeight));
        c.width = Math.max(1, Math.round(img.naturalWidth * scale));
        c.height = Math.max(1, Math.round(img.naturalHeight * scale));
        const ctx = c.getContext('2d')!;
        ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
        const result = c.toDataURL('image/jpeg', .83 - i * .06);
        if (result.startsWith(imagePrefix) && result.length < max) return result;
        size *= .78;
      }
      throw new Error('照片无法压缩，请换一张。');
    };
    return { photo: resize(1440, 458000), thumbnail: resize(112, 12000) };
  } finally { img.removeAttribute('src'); }
}

export function setupEquipment(props: Props) {
  const dialog = $('[data-modal="equipment"]')!;
  const form = $<HTMLFormElement>('[data-eq-form]', dialog)!;
  const body = $('[data-eq-body]', dialog)!;
  const footer = $('[data-eq-footer]', dialog)!;
  const error = $('.eq-error', dialog)!;
  const list = $('[data-eq-list]')!;
  const message = $('[data-eq-message]')!;
  const search = $<HTMLInputElement>('[data-eq-search]')!;
  const archive = $('[data-eq-archive]')!;
  const more = $<HTMLButtonElement>('[data-eq-more]')!;
  const add = $<HTMLButtonElement>('[data-eq-add]')!;
  const icons = $<HTMLTemplateElement>('[data-eq-icons]')!.content;
  const icon = (name: string) => $('[data-glyph="' + name + '"]', icons)!.innerHTML;
  const button = (key: string, text: string, glyph = '', cls = 'button') =>
    '<button type="button" class="' + cls + '" data-eq="' + key + '">' + (glyph ? icon(glyph) : '') + text + '</button>';
  const bind = (key: string, cb: () => void) => {
    const node = $<HTMLButtonElement>('[data-eq="' + key + '"]', dialog);
    if (node) node.onclick = cb;
  };
  let access: Access = { admin: false, writable: false };
  let generation = 0, listing = 0, offset = 0, timer = 0;
  let saving = false;
  const archived = () => archive.getAttribute('aria-pressed') === 'true';
  function request<T>(payload: Record<string, string>, method?: 'GET', signal?: AbortSignal): Promise<T>;
  function request<T>(payload: object, method: 'POST'): Promise<T>;
  function request<T>(payload: object, method = 'GET', signal?: AbortSignal): Promise<T> {
    if (props.paired()) return props.api('/api/warehouse/member-management', {
      method: 'POST', signal, body: JSON.stringify({ resource: 'equipment', method, payload }),
    });
    if (method === 'GET') return props.api('/api/equipment?' + new URLSearchParams(payload as Record<string,string>), { signal });
    return props.api('/api/equipment', { method, body: JSON.stringify(payload) });
  }

  const badge = (item: Item) => '<span class="eq-badge eq-' + item.state + '">' + statuses[item.state] + '</span>';
  function row(g: Item) {
    const reason = g.reason || g.note;
    const glyph = labels.find(([, pattern]) => pattern.test(g.name))?.[0] ?? 'box';
    const photo = g.thumbnail?.startsWith(imagePrefix) ? '<img alt="" loading="lazy" src="' + esc(g.thumbnail) + '">' : icon(glyph);
    const change = access.writable && g.state !== 'retired';
    return `<div class="eq-row" data-id="${esc(g.id)}">
      <button type="button" class="eq-detail"><span class="eq-thumb">${photo}</span>
      <span class="eq-name"><strong>${esc(g.name)}</strong>${g.state === 'active' ? '' : badge(g)}
      <small>${esc(g.code)} · ${time(g.located)}</small></span>
      <span class="eq-place"><b>${icon('pin')}${esc(g.location)}</b>${reason ? '<small>' + esc(reason) + '</small>' : ''}</span></button>
      ${change ? '<button type="button" class="eq-move button" title="更新位置" aria-label="更新位置 ' + esc(g.name) + '">' + icon('edit') + '<span>更新位置</span></button>' : ''}
    </div>`;
  }
  async function load(append = false) {
    clearTimeout(timer);
    const version = ++listing;
    const q = search.value.trim();
    if (!append) { offset = 0; list.replaceChildren(); }
    more.hidden = true;
    message.textContent = '正在查找…';
    try {
      const result = await request<Page>({ q, offset: String(offset), archived: archived() ? '1' : '0' });
      if (version !== listing) return;
      access = { writable: result.writable, admin: result.admin };
      add.hidden = archived() || !result.writable;
      list.insertAdjacentHTML('beforeend', result.items.map(row).join(''));
      offset += result.items.length;
      message.textContent = offset ? '' : q ? '没找到匹配的设备。试试编号、房间或更短的名称。'
        : archived() ? '暂无报废设备' : result.writable ? '还没有设备。点“添加设备”，填名称和位置就能保存。' : '还没有设备';
      if (q && !offset && !archived()) {
        message.insertAdjacentHTML('beforeend', button('retired','搜索已报废设备','archive','text-button'));
        $('button', message)!.onclick = () => archive.click();
      }
      more.hidden = !result.more;
    } catch (err) {
      if (version !== listing) return;
      message.textContent = (err as Error).message || '无法加载设备';
      message.insertAdjacentHTML('beforeend', button('retry', '重新加载','', 'text-button'));
      $('button',message)!.onclick = () => void load();
    }
  }
  function clearDialog() {
    generation++;
    saving = false;
    dialog.classList.remove('open');
    form.onsubmit = null;
    body.replaceChildren(); footer.replaceChildren(); error.textContent = '';
    $('#equipment-title')!.textContent = '设备详情';
  }
  function show(title: string, content: string, actions: string, focus?: string) {
    generation++; saving = false;
    form.onsubmit = ev => ev.preventDefault();
    $('#equipment-title')!.textContent = title;
    body.innerHTML = content; body.scrollTop = 0;
    error.hidden = true;
    footer.innerHTML = actions; footer.hidden = !actions;
    const target = focus ? $<HTMLElement>(focus, body) : null;
    if (!dialog.classList.contains('open')) props.open(dialog, target);
    else if (!matchMedia('(max-width: 720px)').matches) (target ?? $('[data-close-modal]', dialog))?.focus({ preventScroll: true });
  }
  const report = (err: unknown) => {
    error.hidden = false;
    error.textContent = (err as Error).message || '未能保存，请重新核对。';
  };
  function submit(label: string, danger = false) {
    return button('cancel', '取消') + '<button type="submit" class="button ' +
      (danger ? 'eq-danger' : 'primary') + '">' + label + '</button>';
  }
  function onSave(data: () => object, success: string, back: () => void, current?: Item) {
    bind('cancel', back);
    form.onsubmit = async ev => {
      ev.preventDefault();
      if (saving) return;
      const ticket = generation;
      saving = true;
      const save = $<HTMLButtonElement>('[type=submit]', footer)!;
      save.disabled = true;
      error.hidden = true;
      try {
        await request(data(), 'POST');
        if (ticket !== generation) return;
        props.close();
        if (!current) { search.value = ''; archive.setAttribute('aria-pressed', 'false'); }
        props.toast(success);
        void load();
      } catch (err) {
        if (ticket !== generation) return;
        saving = false; save.disabled = false; report(err);
        if ((err as {status?:number}).status === 409 && current) {
          error.insertAdjacentHTML('beforeend', button('reload', '查看最新记录', '','text-button'));
          bind('reload', () => void open(current.id));
        }
      }
    };
  }
  const info = (g:Item) => '<div class="eq-where"><small>' + (g.state === 'retired' ? '最后位置' : '上次确认位置') +
    '</small><strong>' + icon('pin') + esc(g.location) + '</strong><small>' + time(g.located) + '</small></div>';
  const note = (g:Item) => g.reason ? '<p class="eq-reason">' + esc(g.reason) + (g.changed ? '<small>' + time(g.changed) + '</small>' : '') + '</p>' : '';
  const history = (g:Item) => (g.history ?? []).map(h => {
    const desc = h.state ? (h.previous === h.state ? '修改停用原因' : statuses[h.previous!] + ' → ' + statuses[h.state])
        + (h.reason ? ' · ' + h.reason : '') : h.location ? (h.action === 'create' ? '添加设备 · ' : h.from === h.location ? '确认位置 · ' : '移至 ') + h.location
        : h.photo ? (h.photo === 'removed' ? '移除照片' : '更新照片') : '更新设备资料';
    return '<li>' + esc(desc) + '<small>' + time(h) + '</small></li>';
  }).join('');
  function detail(g: Item) {
    const writable = access.writable && g.state !== 'retired';
    const photo = g.photo?.startsWith(imagePrefix) ? button('zoom', '<img src="' + esc(g.photo) + '" alt="查看设备大图">', '', 'eq-photo') : '';
    show(g.name, `<div class="eq-inline"><div>${badge(g)} <small>${esc(g.code)}</small></div>
      ${access.admin ? button('state', g.state === 'retired' ? '撤销报废' : '修改状态','edit','text-button') : ''}</div>
      ${note(g)}${info(g)}
      <div class="eq-home">常放位置　${esc(g.home)}</div>
      ${photo}<div class="eq-inline"><b>照片与备注</b>${writable ? button('edit','编辑资料','edit','text-button') : ''}</div>
      <p class="eq-note">${esc(g.note || '暂无备注')}</p>
      ${g.edited ? '<small>' + time(g.edited) + '</small>' : ''}
      <details class="eq-log"><summary>最近变更</summary><ol>${history(g)}</ol></details>`,
      writable ? button('verify','确认还在这','check') + button('move','更新位置','pin','button primary') : '');
    bind('zoom', () => {
      show(g.name, '<img class="eq-full" alt="设备实物" src="' + esc(g.photo) + '">', button('back','返回详情','back'));
      bind('back', () => detail(g));
    });
    bind('state', () => changeState(g)); bind('edit', () => editor(g));
    bind('move', () => move(g));
    bind('verify', () => {
      footer.innerHTML = '<button type="submit" class="button primary" disabled>正在确认…</button>';
      onSave(() => ({ id:g.id, version:g.version, action:'move', location:g.location }), '位置已确认', () => detail(g), g);
      form.requestSubmit();
    });
  }
  async function open(id: string, moving = false) {
    show('设备详情', '正在读取…', '');
    const ticket = generation;
    try {
      const result = await request<Access & {item: Item}>({ id });
      if (ticket !== generation) return;
      access = { writable:result.writable, admin:result.admin };
      if (moving && result.writable && result.item.state !== 'retired') move(result.item);
      else detail(result.item);
    } catch (err) {
      if (ticket !== generation) return;
      body.textContent = '无法读取设备。'; report(err);
      footer.hidden = false; footer.innerHTML = button('again','重试');
      bind('again', () => void open(id, moving));
    }
  }
  const field = (id:string, label:string, max:number, hint:string, value = '') =>
    `<div class="field"><label for="eq-${id}">${label}</label><input id="eq-${id}" required maxlength="${max}" placeholder="${hint}" value="${esc(value)}" /></div>`;
  const val = (id:string) => $<HTMLInputElement>('#eq-' + id, body)!.value.trim();
  function move(g: Item) {
    const prev = (g.history ?? []).flatMap(h => h.location ? [h.location] : []);
    const options = [...new Set([g.home, ...prev])].filter(value => value !== g.location).slice(0, 3);
    const back = () => detail(g);
    show('更新位置 · ' + g.name, note(g) + info(g) +
      field('location', '现在放在哪里？', 100, '房间、柜号、层架或实验台') +
      '<div class="eq-options">' + options.map((value,i) => button('pick' + i, (value === g.home ? '放回 ' : '') + esc(value))).join('') + '</div>',
      submit('保存位置'), '#eq-location');
    const input = $<HTMLInputElement>('#eq-location')!;
    options.forEach((option,i) => bind('pick' + i, () => { input.value = option; input.dispatchEvent(new Event('input')); }));
    input.oninput = () => {
      $$('button', $('.eq-options')!).forEach((b,i) => b.setAttribute('aria-pressed', String(options[i] === input.value)));
    };
    onSave(() => ({ id:g.id, version:g.version, action:'move', location:input.value.trim() }), '位置已更新', back, g);
  }
  function editor(g?: Item) {
    const id = g?.id ?? props.uuid();
    const back = g ? () => detail(g) : props.close;
    show(g ? '编辑设备资料' : '添加设备', field('name','设备名称',60,'例如，红外测温仪',g?.name) +
      (g ? field('home','常放位置',100,'平时收在哪里',g.home) + '<small>移动设备请用“更新位置”，当前在 ' + esc(g.location) + '。</small>'
        : field('location','存放位置',100,'例如，302 · B 柜第 2 层')) +
      `<div class="field"><label for="eq-note">备注（选填）</label>
      <textarea id="eq-note" rows="2" maxlength="300" placeholder="外观、附件或使用提醒">${esc(g?.note)}</textarea></div>
      <div class="eq-preview"></div><div class="eq-tools">
      ${button('take','拍照','camera')}${button('choose','选照片','image')}${button('remove','移除','','text-button')}
      <input type="file" hidden accept="image/*" capture="environment"><input type="file" hidden accept="image/*"></div>
      <small>照片选填，实验室成员可见。</small>`,
      submit(g ? '保存资料' : '添加设备'), g ? '#eq-note' : '#eq-name');
    const ticket = generation;
    let pair: { photo: string | null; thumbnail?: string } | undefined;
    const photos = $$<HTMLInputElement>('input[type=file]', body);
    const preview = $('.eq-preview', body)!;
    const renderPhoto = () => {
      const src = pair ? pair.photo : g?.photo;
      preview.innerHTML = src?.startsWith(imagePrefix) ? '<img alt="设备照片预览" src="' + esc(src) + '">' : '';
      $('[data-eq="remove"]', body)!.hidden = !src;
    };
    bind('take', () => photos[0].click()); bind('choose', () => photos[1].click());
    bind('remove', () => { pair = { photo: null }; renderPhoto(); });
    for (const input of photos) input.onchange = async () => {
      const file = input.files?.[0];
      if (!file || saving) return;
      input.value = '';
      const buttons = $$<HTMLButtonElement>('.eq-tools button, button[type=submit]', form);
      buttons.forEach(b => b.disabled = true); saving = true;
      error.hidden = true; preview.textContent = '正在处理照片…';
      try { pair = await photoPair(file); }
      catch (err) { if (generation === ticket) report(err); }
      finally {
        if (generation === ticket) { saving = false; buttons.forEach(b => b.disabled = false); renderPhoto(); }
      }
    };
    renderPhoto();
    onSave(() => ({ id, name:val('name'), note:val('note'), ...pair,
      ...(g ? { action:'edit', home:val('home'), version:g.version } : { action:'create', location:val('location') }) }),
      g ? '设备资料已更新' : '设备已添加', back, g);
  }
  function changeState(g: Item) {
    const actions = {
      pause: ['暂停使用', '提醒大家暂勿使用，仍可更新位置', 'paused', 'pause', '确认停用'],
      resume: ['恢复使用', '请先确认设备已可正常使用', 'active', 'active', '确认恢复使用'],
      update: ['修改停用原因', '更新维修进度，保持停用', 'paused', 'edit', '保存原因'],
      retire: ['标记报废', '从常用列表收起，保留只读档案', 'retired', 'archive', '确认报废'],
      undo: ['撤销报废', '先设为停用，确认可用后再恢复使用', 'paused', 'undo', '撤销并设为停用'],
    } as const;
    type Key = keyof typeof actions;
    const available: Key[] = g.state === 'paused' ? ['resume','update','retire'] : ['pause','retire'];
    const summary = '<strong>' + esc(g.name) + '</strong> · ' + esc(g.code);
    const back = () => detail(g);
    const pick = (key: Key) => {
      const [title, help, state, ,confirm] = actions[key];
      const optional = key === 'resume';
      show(title, summary + '<p class="eq-note">' + help + '。</p>' +
        '<div class="field"><label for="eq-reason">' + (optional ? '说明（选填）' : '原因') +
        '</label><textarea id="eq-reason" rows="3" maxlength="120" ' + (optional ? '' : 'required') +
        ' placeholder="让大家了解情况">' + (key === 'update' ? esc(g.reason) : '') + '</textarea></div>',
        submit(confirm, key === 'retire'), '#eq-reason');
      const submitButton = $<HTMLButtonElement>('[type=submit]', footer)!;
      const reason = $('#eq-reason', body)!;
      const check = () => { submitButton.disabled = !optional && (!val('reason') || key === 'update' && val('reason') === g.reason); };
      reason.oninput = check; check();
      onSave(() => ({ action:'state', id:g.id, version:g.version, state, reason: val('reason') }),
        '设备状态已更新 · ' + statuses[state], back, g);
    };
    if (g.state === 'retired') return pick('undo');
    show('修改设备状态', summary + '<div class="eq-status-options">' + available.map(key => {
      const [title, help, ,glyph] = actions[key];
      return button(key, '<span>' + title + '<small>' + help + '</small></span>' + icon('next'), glyph, 'eq-action');
    }).join('') + '</div>', button('back','返回详情','back'));
    available.forEach(key => bind(key, () => pick(key)));
    bind('back', back);
  }

  list.onclick = ev => {
    const node = (ev.target as Element).closest('button');
    const id = node?.closest<HTMLElement>('[data-id]')?.dataset.id;
    if (node && id) void open(id, node.classList.contains('eq-move'));
  };
  add.onclick = () => editor();
  more.onclick = () => void load(true);
  archive.onclick = () => { archive.setAttribute('aria-pressed',String(!archived())); void load(); };
  $('[data-eq-refresh]')!.onclick = () => void load();
  search.oninput = () => {
    listing++; clearTimeout(timer);
    timer = window.setTimeout(() => void load(), 180);
  };
  search.onkeydown = ev => { if (ev.key === 'Enter' && !ev.isComposing) { ev.preventDefault(); void load(); } };
  return {
    clearDialog,
    reset() {
      clearDialog(); listing++; clearTimeout(timer);
      search.value = ''; archive.setAttribute('aria-pressed','false');
      list.replaceChildren(); message.textContent = ''; more.hidden = add.hidden = true;
    },
    search(q: string, signal: AbortSignal) {
      return request<Page>({ q }, 'GET', signal);
    },
    enter(q = '') {
      search.value = q; archive.setAttribute('aria-pressed','false');
      void load();
    },
  };
}
