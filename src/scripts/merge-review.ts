// Reuse the existing owner settings dialog and confirmation/focus behavior.
// Never persist a pairing code or use the browser's balances for a write.
type Row = {
  targetMaterial: string; targetMember: string; userName: string; groupName: string;
  materialName: string; type: 'in' | 'out'; quantity: number; unit: string; counterparty: string;
  occurredAt: string; before: number; after: number; note: string;
};
type Inbox = {
  attempt: string; digest: string; approved: boolean; expires: number;
  total: number; rows: Row[]; labelTotal: number;
  labels: { label: string; name: string; spec: string; unit: string; materialId: string }[];
};
type Selection = { planId: string; estimateId: string; count: number; recorded: number };
const reference = (attempt: string) => '申请号 ' + attempt.slice(0, 8).toUpperCase();
export type Proposal = Omit<Selection, 'recorded'> & { digest: string; attempt: string; origin: string };
type Tools = {
  post: <T>(payload: object) => Promise<T>;
  askConfirmation: (options: { title: string; message: string; confirmLabel: string; focusCancel?: boolean }) => Promise<boolean>;
  formatNumber: (n: number) => string;
  formatExportTime: (time: string) => string;
  active: () => boolean;
  reload: (connected?: boolean, message?: string) => Promise<void>;
  review: HTMLElement; actions: HTMLElement; status: HTMLElement; intro: HTMLElement; heading: HTMLElement;
  code: HTMLInputElement; codeField: HTMLElement; scope: HTMLElement; explanation: HTMLElement;
};

export function mergeControls(tools: Tools) {
  const { post, askConfirmation, formatNumber, formatExportTime, active, reload, review, actions,
    status, intro, heading, code, codeField, scope, explanation } = tools;
  function button(parent: HTMLElement, label: string, primary: boolean, run: () => Promise<void>, feedback = status) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = primary ? 'button primary' : 'button';
    action.textContent = label;
    action.onclick = async () => {
      if (!active()) return;
      const siblings = [...parent.querySelectorAll('button')].filter(item => !item.disabled);
      siblings.forEach(item => { item.disabled = true; });
      try { await run(); }
      catch (error) { if (active() && action.isConnected) feedback.textContent = (error as Error).message; }
      finally { siblings.forEach(item => { item.disabled = false; }); }
    };
    parent.append(action);
    return action;
  }
  const confirm = async (title: string, message: string, confirmLabel: string) =>
    await askConfirmation({ title, message, confirmLabel, focusCancel: true }) && active();
  function start(title: string, description: string) {
    heading.textContent = title;
    intro.textContent = description;
    actions.replaceChildren();
    review.replaceChildren();
    review.hidden = scope.hidden = explanation.hidden = codeField.hidden = true;
    status.textContent = '';
    heading.tabIndex = -1;
    heading.focus();
  }

  function recover(digest: string) {
    start('核对上次合并结果', '本机已暂停登记。请粘贴原服务器的配对码，查询上次是否成功。查询不会重复上传。');
    codeField.hidden = false;
    code.readOnly = false;
    async function check(cancel: boolean) {
      const value = code.value.trim();
      if (!value) { code.focus(); throw new Error('请先粘贴原配对码。'); }
      if (cancel && !await confirm('撤销未完成的合并？', '如果服务器尚未入账，将取消这次请求并保留本机库存。如果已经入账，将继续同步，不会删除流水。', '核对并撤销')) return;
      status.textContent = '正在核对服务器记录…';
      const result = await post<{ cancelled?: boolean; configured?: boolean } | null>({
        action: cancel ? 'merge-cancel' : 'merge-recover', code: value, confirmation: digest });
      if (!active()) return;
      if (result?.configured || result?.cancelled) await reload(result.configured, result.cancelled ? '已取消申请，原库存不变。' : undefined);
      else throw new Error('未查到结果，请重新打开仓库同步查看状态。');
    }
    button(actions, '撤销未入账请求', false, () => check(true));
    button(actions, '查询合并结果', true, () => check(false));
  }

  function offer(output: HTMLElement, selection: Selection, origin: string) {
    const { count, recorded, planId, estimateId } = selection;
    const feedback = document.createElement('p');
    feedback.setAttribute('role', 'status');
    output.append(feedback);
    const send = button(output, '发送给服务器核对', true, async () => {
      const value = code.value.trim();
      if (!await confirm('发送核对清单？', `将向 ${origin} 发送 ${count} 笔流水（含姓名、去向和备注）及旧标签对应关系。此时不会修改库存。`, '发送清单')
          || !send.isConnected || value !== code.value.trim()) return;
      feedback.textContent = '正在发送清单…';
      const response = await post<{ digest: string; attempt: string }>({ action: 'merge-propose', code: value, planId, estimateId });
      if (!active() || !send.isConnected) return;
      resume({ planId, estimateId, count, origin, ...response }, recorded);
    }, feedback);
  }

  function resume(proposal: Proposal, recorded?: number) {
    const { planId, estimateId, attempt, digest, count, origin } = proposal;
    const input = { code: '', planId, estimateId, attempt, confirmation: digest };
    start('等待服务器核对', `${reference(attempt)} · 拟新增 ${count} 笔` + (recorded ? `，跳过已登记的 ${recorded} 笔` : ''));
    codeField.hidden = recorded !== undefined;
    status.textContent = codeField.hidden
      ? `请在 ${origin} 打开「仓库同步」，核对申请号和清单。两端库存尚未修改。`
      : `请粘贴 ${origin} 的原配对码，继续核对本次申请。`;
    async function finish() {
      if (!await confirm('合并并开启同步？', `双方先备份。服务器将新增 ${count} 笔流水，本机保留原流水，改用服务器的库存和成员。此操作不能一键撤回。`, '确认合并')) return;
      status.textContent = '正在备份、合并并连接服务器…';
      try {
        const result = await post<{ configured: boolean }>({ ...input, action: 'merge-submit' });
        if (!result.configured) throw new Error('请核对上次合并结果。');
      } catch (error) {
        if (!active()) return;
        await reload(false, (error as Error).message);
        return;
      }
      if (active()) await reload(true);
    }
    button(actions, '查询审批结果', true, async () => {
      input.code = code.value.trim();
      if (!input.code) { code.focus(); throw new Error('请先粘贴原配对码。'); }
      status.textContent = '正在查询审批结果…';
      const result = await post<{ state: string }>({ ...input, action: 'merge-status' });
      if (!active()) return;
      if (result.state === 'waiting') {
        status.textContent = '服务器尚未批准。请用服务器所有者账号打开「仓库同步」，查看合并申请。';
        return;
      }
      actions.replaceChildren();
      codeField.hidden = true;
      if (result.state !== 'approved') {
        heading.textContent = '申请已关闭';
        status.textContent = '请求已被拒绝或已过期，未执行合并。请重新核对。';
        button(actions, '重新核对', false, () => reload()).focus();
        return;
      }
      heading.textContent = '服务器已批准';
      status.textContent = '双方库存尚未修改。请确认是否按清单合并。';
      button(actions, '合并并开启同步', true, finish).focus();
    });
  }

  async function inbox(page = 1, attempt?: string) {
    const { request } = await post<{ request: Inbox | null }>({ action: 'merge-inbox', page, attempt });
    if (!active()) return;
    if (!request) {
      status.textContent = '暂时没有待核对的合并申请。';
      return;
    }
    const { digest, rows, total, labels, labelTotal, approved, expires, attempt: requestId } = request;
    const pages = Math.ceil(Math.max(total, labelTotal) / 20);
    const expiry = formatExportTime(new Date(expires).toISOString());
    start(approved ? '已批准，等待登记机确认' : '核对合并申请', `${reference(requestId)} · 有效至 ${expiry}`);
    review.hidden = false;
    function table(name: string, columns: string[]) {
      const node = document.createElement('table');
      node.setAttribute('aria-label', name);
      const row = node.createTHead().insertRow();
      for (const column of columns) {
        const th = document.createElement('th');
        th.scope = 'col';
        th.textContent = column;
        row.append(th);
      }
      review.append(node);
      return node.createTBody();
    }
    function cell(row: HTMLTableRowElement, text: string, ...lines: string[]) {
      const td = row.insertCell();
      td.textContent = text;
      for (const line of lines.filter(Boolean)) {
        const small = document.createElement('small');
        small.textContent = line;
        td.append(small);
      }
    }
    if (rows.length) {
      const body = table('待合并流水', ['耗材与登记人', '登记数量', '库存变化']);
      for (const entry of rows) {
        const row = body.insertRow();
        const incoming = entry.type === 'in';
        cell(row, entry.targetMaterial, entry.targetMaterial !== entry.materialName ? '原名：' + entry.materialName : '',
          entry.targetMember + ' · ' + entry.groupName, entry.targetMember !== entry.userName ? '登记时：' + entry.userName : '',
          formatExportTime(entry.occurredAt), entry.counterparty && (incoming ? '来源：' : '去向：') + entry.counterparty, entry.note);
        cell(row, incoming ? '入库' : '出库', formatNumber(entry.quantity) + ' ' + entry.unit);
        cell(row, formatNumber(entry.before) + ' → ' + formatNumber(entry.after));
      }
    }
    if (labels.length) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = '查看旧标签对应关系';
      const body = table('旧标签对应关系', ['服务器耗材', '标签编号']);
      for (const entry of labels) {
        const row = body.insertRow();
        cell(row, entry.name, [entry.spec, entry.unit].filter(Boolean).join(' · '));
        const numbers = document.createElement('details');
        const title = document.createElement('summary');
        title.textContent = '旧码尾号 ' + entry.label.slice(-6);
        numbers.append(title);
        for (const text of ['旧码：' + entry.label, '现码：' + entry.materialId]) {
          const value = document.createElement('small');
          value.textContent = text;
          numbers.append(value);
        }
        row.insertCell().append(numbers);
      }
      details.append(summary, body.parentElement!);
      review.append(details);
    }
    async function decide(accept: boolean) {
      if (!await confirm(accept ? '批准这份清单？' : '拒绝这份清单？', accept
        ? `登记机确认后，服务器将新增 ${total} 笔流水并保留 ${labelTotal} 个旧标签。批准本身不修改库存。`
        : '本次申请将失效。已入账的流水不会被撤销。', accept ? '确认批准' : '确认拒绝')) return;
      status.textContent = '正在处理申请…';
      await post({ action: accept ? 'merge-approve' : 'merge-reject', attempt: requestId, confirmation: digest });
      if (!active()) return;
      if (accept) await inbox();
      else await reload(false, '已拒绝申请。未提交的清单已失效。');
    }
    status.textContent = `拟新增 ${total} 笔流水，保留 ${labelTotal} 个旧标签。\n`
      + (approved ? '请回到登记机查询审批结果并确认合并。' : '请核对申请号和清单。批准后仍需登记机确认。');
    if (pages > 1) {
      const nav = document.createElement('nav');
      nav.className = 'record-pagination';
      nav.setAttribute('aria-label', '合并清单分页');
      button(nav, '上一页', false, () => inbox(page - 1, request.attempt)).disabled = page === 1;
      nav.append(`第 ${page} / ${pages} 页`);
      button(nav, '下一页', false, () => inbox(page + 1, request.attempt)).disabled = page === pages;
      review.append(nav);
    }
    button(actions, approved ? '撤销批准' : '拒绝申请', false, () => decide(false));
    if (!approved && page === pages) button(actions, '批准清单', true, () => decide(true));
  }
  return { offer, recover, resume, inbox };
}
