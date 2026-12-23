export type StockEventType = 'use' | 'use_correction' | 'state_change' | 'access_change' | 'transfer' | 'dispose' | 'adjustment';
type LocalLedgerRow = {
  name: string; occurredAt: string; kind: 'changed' | 'onlyLocal';
  localIndex?: number; member?: string; group?: string; counterparty?: string; reason?: string;
  type: 'in' | 'out' | StockEventType; quantity: number; unit: string;
};
type LedgerComparison = { state: 'limit' | 'unavailable' } | {
  state: 'ready'; same: number; changed: number; onlyLocal: number; onlyRemote: number;
  reviewId?: string; examples: LocalLedgerRow[];
};
type ReviewPage<T> = { total: number; reviewId?: string; examples: T[] };
type MappingPreview = ReviewPage<{
  kind: 'member' | 'material'; name: string; detail: string; remoteName?: string; remoteDetail?: string;
  reason: string; key?: string;
}> & { planId: string };
type StockEstimate = ReviewPage<{
  name: string; remoteName?: string; before?: number; after?: number; unit?: string; reason?: string; count: number; recorded: number;
}> & { included: number; excluded: number; recorded: number; pending: number; estimateId?: string };
export type PairingDifferences = {
  canPropose?: boolean;
  onlyLocal: number; onlyRemote: number; quantities: number; profiles: number;
  directory: boolean; units: boolean; pending: boolean; history: 'same' | 'different' | 'unverified';
  ledger?: LedgerComparison;
  mapping?: MappingPreview;
  reviewId?: string;
  examples: { name: string; remoteName?: string; local: string | null; remote: string | null; kind: string }[];
};

type ReviewTools = {
  offerMerge?: (output: HTMLElement, selection: { planId: string; estimateId: string; count: number; recorded: number }) => void;
  api: <T>(url: string, options: RequestInit) => Promise<T>;
  formatNumber: (value: number) => string;
  formatExportTime: (value: string) => string;
  eventTypeLabel: (event: { eventType: StockEventType }) => string;
  cloneButtonIcon: (selector: string) => SVGElement | null;
};

export function renderPairingDifferences(container: HTMLElement, diff: PairingDifferences, tools: ReviewTools) {
  const { api, formatNumber, formatExportTime, eventTypeLabel, cloneButtonIcon } = tools;
  renderSummary();

  function renderSummary() {
    const reasons = [
      diff.onlyLocal && `仅本机 ${diff.onlyLocal} 项`, diff.onlyRemote && `仅服务器 ${diff.onlyRemote} 项`,
      diff.quantities && `数量或单位不同 ${diff.quantities} 项`, diff.profiles && `档案不同 ${diff.profiles} 项`,
      diff.directory && '成员或分组不同', diff.units && '库存单元或状态不同',
      diff.history === 'different' && !diff.ledger && '历史流水不同', diff.history === 'unverified' && '服务器未提供流水核对结果',
      diff.pending && '本机仍有未同步的登记',
    ].filter(Boolean);
    const summary = document.createElement('p');
    summary.textContent = reasons.join(' · ');
    container.replaceChildren(summary);
    container.hidden = false;
    summary.hidden = !reasons.length;
    const ledger = diff.ledger;
    if (ledger) {
      const outcome = document.createElement('p');
      outcome.setAttribute('role', 'status');
      container.append(outcome);
      if (ledger.state === 'ready') {
        outcome.textContent = `流水与库存事件：一致 ${ledger.same} 笔。未匹配的编号：本机 ${ledger.onlyLocal} 笔，服务器 ${ledger.onlyRemote} 笔。`
          + (ledger.changed ? `另有 ${ledger.changed} 笔编号相同、内容不同，请勿重复登记。` : '')
          + (ledger.onlyRemote || ledger.changed ? '请在服务器的记录页查看明细。' : '');
        if (diff.mapping) renderMappingPreview(container, diff.mapping, ledger);
        else renderReviewTable(container, ledger, {
          title: `查看本机 ${ledger.onlyLocal + ledger.changed} 笔差异记录`, total: ledger.onlyLocal + ledger.changed,
          name: '本机差异记录', search: '按耗材搜索记录', columns: ['耗材与时间', '操作', '差异'],
          render(row, example) {
            const first = row.insertCell();
            first.textContent = example.name;
            const time = document.createElement('time');
            time.dateTime = example.occurredAt;
            time.textContent = formatExportTime(example.occurredAt);
            first.append(time);
            const type = example.type === 'in' ? '入库' : example.type === 'out' ? '出库' : eventTypeLabel({ eventType: example.type });
            row.insertCell().textContent = `${type} ${formatNumber(example.quantity)} ${example.unit}`.trim();
            row.insertCell().textContent = example.kind === 'changed' ? '同号内容不同' : '仅本机';
          },
        });
      } else {
        outcome.textContent = ledger.state === 'limit'
          ? '单端超过 32,768 笔，未做逐笔核对。请分别导出记录核对。'
          : '未取得完整的服务器核对信息。请分别导出记录核对。';
      }
    }
    const total = diff.onlyLocal + diff.onlyRemote + diff.quantities + diff.profiles;
    renderReviewTable(container, diff, {
      title: `查看 ${total} 项耗材差异`, total, name: '本机和服务器的耗材差异',
      search: '搜索差异耗材', columns: ['耗材', '本机', '服务器'],
      render(row, example) {
        row.insertCell().textContent = example.name + (example.kind === 'profiles' ? '（档案不同）' : '');
        row.insertCell().textContent = example.local ?? '无此档案';
        row.insertCell().textContent = (example.remoteName ? example.remoteName + ' · ' : '') + (example.remote ?? '无此档案');
      },
    });
  }

  function renderMappingPreview(container: HTMLElement, plan: MappingPreview, ledger: Extract<LedgerComparison, {state: 'ready'}>) {
    const details = document.createElement('details');
    const label = document.createElement('summary');
    label.textContent = '核对档案和流水，试算库存';
    const help = document.createElement('p');
    help.textContent = plan.total
      ? '只勾选能确定是同一人或同一种耗材的档案。编号一致的档案已自动对应。'
      : '两端档案编号一致，无需手动选择。';
    help.textContent += '试算不会修改库存或开启同步。';
    const chosen = new Set<string>();
    const include = new Set<number>(), recorded = new Set<number>();
    const run = document.createElement('button');
    run.type = 'button';
    run.className = 'button tonal';
    run.textContent = '试算库存';
    const icon = document.querySelector<HTMLTemplateElement>('[data-stocktake-count-icon-template]');
    if (icon) run.prepend(icon.content.cloneNode(true));
    const status = document.createElement('p');
    status.setAttribute('role', 'status');
    const output = document.createElement('div');
    let revision = 0;
    function changed() {
      revision++;
      output.replaceChildren();
      status.textContent = `已确认档案 ${chosen.size} 项，选入 ${include.size} 笔，服务器已登记 ${recorded.size} 笔。`;
    }
    const describe = (cell: HTMLElement, name: string, detail?: string) => {
      cell.textContent = name;
      if (!detail) return;
      const note = document.createElement('small');
      note.textContent = detail;
      cell.append(note);
    };
    details.append(label, help);
    renderReviewTable(details, plan, {
      inline: true, title: '档案对应', total: plan.total, name: '档案对应', search: '搜索成员或耗材',
      columns: ['本机', '服务器', '是否对应'],
      render(row, item) {
        const kind = item.kind === 'member' ? '成员' : '耗材';
        describe(row.insertCell(), item.name, kind + ' · ' + item.detail);
        describe(row.insertCell(), item.remoteName ?? '—', item.remoteDetail);
        const cell = row.insertCell();
        const key = item.key;
        if (!key) { cell.textContent = item.reason; return; }
        const choice = document.createElement('label');
        choice.className = 'mapping-check';
        const input = document.createElement('input');
        input.type = 'checkbox';
        input.checked = chosen.has(key);
        input.setAttribute('aria-label', '确认对应' + kind + '：' + item.name);
        input.onchange = () => {
          if (input.checked) chosen.add(key);
          else chosen.delete(key);
          changed();
        };
        choice.append(input);
        cell.append(choice);
      },
    });
    const guidance = document.createElement('p');
    guidance.textContent = '对照服务器记录：漏记选「计入」，重复选「已登记」。再点一次可撤销。';
    details.append(guidance);
    renderReviewTable(details, ledger, {
      inline: true, title: '本机差异记录', total: ledger.onlyLocal, name: '本机差异记录',
      search: '搜索耗材、登记人或来源去向', columns: ['本机登记', '本次试算'],
      render(row, item) {
        const type = item.type === 'in' ? '入库' : item.type === 'out' ? '出库' : eventTypeLabel({ eventType: item.type });
        const text = `${item.name} · ${type} ${formatNumber(item.quantity)} ${item.unit}`.trim();
        const identity = [item.member && '登记时：' + item.member, item.group].filter(Boolean).join(' · ');
        const first = row.insertCell();
        describe(first, text, identity);
        if (item.counterparty) {
          const party = document.createElement('small');
          party.textContent = (item.type === 'in' ? '来源：' : '去向：') + item.counterparty;
          first.append(party);
        }
        const time = document.createElement('time');
        time.dateTime = item.occurredAt;
        time.textContent = formatExportTime(item.occurredAt);
        first.append(time);
        const cell = row.insertCell();
        const index = item.localIndex;
        if (index === undefined) { cell.textContent = item.reason ?? '暂不能试算'; return; }
        const controls = document.createElement('div');
        controls.className = 'ledger-choices';
        controls.setAttribute('role', 'group');
        controls.setAttribute('aria-label', first.textContent ?? text);
        const choice = (name: string, values: Set<number>) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'button';
          button.textContent = name;
          button.setAttribute('aria-pressed', String(values.has(index)));
          button.onclick = () => {
            const selected = !values.has(index);
            include.delete(index);
            recorded.delete(index);
            if (selected) values.add(index);
            for (const toggle of controls.querySelectorAll('button')) {
              toggle.setAttribute('aria-pressed', String(selected && toggle === button));
            }
            changed();
          };
          controls.append(button);
        };
        choice('计入', include);
        choice('已登记', recorded);
        cell.append(controls);
      },
    });
    run.onclick = async () => {
      const version = ++revision;
      run.disabled = true;
      output.replaceChildren();
      status.textContent = '正在试算…';
      try {
        const estimate = await api<StockEstimate>('/api/warehouse-sync/settings', {
          method: 'POST', body: JSON.stringify({ action: 'review-estimate', planId: plan.planId,
            confirmed: [...chosen], include: [...include], recorded: [...recorded] }),
        });
        if (!details.isConnected || version !== revision) return;
        status.textContent = `已试算 ${estimate.included} 笔，未计入 ${estimate.excluded} 笔。`
          + (estimate.recorded ? `另有 ${estimate.recorded} 笔已在服务器登记。` : '')
          + (estimate.pending ? `还有 ${estimate.pending} 笔待核对，相关耗材暂不试算。` : '')
          + '两端库存均未修改。';
        renderReviewTable(output, estimate, {
          inline: true, title: '试算结果', total: estimate.total, name: '试算结果', search: '搜索试算耗材',
          columns: ['耗材', '核对时库存', '预计库存'],
          render(row, item) {
            describe(row.insertCell(), item.remoteName ?? item.name, `本机 ${item.count} 笔`
              + (item.recorded ? `，已登记 ${item.recorded} 笔` : ''));
            const amount = (n?: number) => n === undefined ? '—' : formatNumber(n) + ' ' + item.unit;
            row.insertCell().textContent = amount(item.before);
            row.insertCell().textContent = item.reason ?? amount(item.after);
          },
        });
        if (diff.canPropose && estimate.estimateId && !estimate.excluded && !estimate.pending) {
          if (chosen.size !== plan.total) status.textContent += '请确认所有档案，包括已登记的流水，再重新试算。';
          else tools.offerMerge?.(output, { planId: plan.planId, estimateId: estimate.estimateId,
            count: estimate.included, recorded: estimate.recorded });
        }
        output.scrollIntoView({ block: 'nearest' });
      } catch (error) {
        if (version === revision) status.textContent = (error as Error).message;
      } finally { run.disabled = false; }
    };
    details.append(run, status, output);
    container.append(details);
  }

  function renderReviewTable<T>(container: HTMLElement, diff: { reviewId?: string; examples: T[] }, options: {
    title: string; total: number; name: string; search: string; columns: string[];
    inline?: boolean;
    render: (row: HTMLTableRowElement, example: T) => void;
  }) {
    if (!diff.examples.length) return;
    const details = options.inline ? container : document.createElement('details');
    if (!options.inline) {
      const label = document.createElement('summary');
      label.textContent = options.title;
      details.append(label);
      container.append(details);
    }
    const table = document.createElement('table');
    table.setAttribute('aria-label', options.name);
    const head = table.createTHead().insertRow();
    for (const name of options.columns) {
      const th = document.createElement('th');
      th.scope = 'col';
      th.textContent = name;
      head.append(th);
    }
    const body = table.createTBody();
    function showRows(rows: T[]) {
      body.replaceChildren();
      table.hidden = !rows.length;
      for (const example of rows) options.render(body.insertRow(), example);
    }
    showRows(diff.examples);
    details.append(table);
    if (!diff.reviewId) return;
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = options.search;
    search.setAttribute('aria-label', search.placeholder);
    search.maxLength = 160;
    const field = document.createElement('label');
    field.className = 'field';
    const title = document.createElement('small');
    title.textContent = options.name;
    field.append(title, search);
    table.before(field);
    const nav = document.createElement('nav');
    nav.className = 'record-pagination';
    nav.setAttribute('aria-label', options.name + '分页');
    function arrow(direction: 'previous' | 'next', title: string) {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = title;
      button.setAttribute('aria-label', title);
      button.className = 'icon-button';
      const icon = cloneButtonIcon(`[data-record-page-${direction}]`);
      if (icon) button.append(icon);
      else button.textContent = title;
      return button;
    }
    const prev = arrow('previous', '上一页');
    const next = arrow('next', '下一页');
    const range = document.createElement('span');
    range.className = 'record-pagination-summary';
    range.setAttribute('aria-live', 'polite');
    nav.append(prev, range, next);
    details.append(nav);
    const size = diff.examples.length;
    let page = 1;
    let serial = 0;
    let timer: number;
    function setRange(count: number) {
      prev.disabled = page === 1;
      next.disabled = page * size >= count;
      nav.classList.toggle('single-page', count <= size);
      range.textContent = count > size ? `第 ${page} / ${Math.ceil(count / size)} 页，共 ${count} 项`
        : count ? `共 ${count} 项`
        : options.name === '本机差异记录' ? '没有匹配的登记' : options.inline ? '没有匹配的档案' : '没有匹配的耗材';
    }
    setRange(options.total);
    function loadPage(target: number, delay = 0) {
      const id = ++serial;
      window.clearTimeout(timer);
      prev.disabled = next.disabled = true;
      range.textContent = '正在核对…';
      timer = window.setTimeout(async () => {
        if (!details.isConnected) return;
        try {
          const data = await api<{ total: number; examples: T[] }>('/api/warehouse-sync/settings', {
            method: 'POST', body: JSON.stringify({ action: 'review-page', reviewId: diff.reviewId, page: target, query: search.value }),
          });
          if (id !== serial || !details.isConnected) return;
          page = target;
          showRows(data.examples);
          setRange(data.total);
        } catch (error) {
          if (id !== serial || !details.isConnected) return;
          showRows([]);
          range.textContent = (error as Error).message;
        }
      }, delay);
    }
    prev.onclick = () => loadPage(page - 1);
    next.onclick = () => loadPage(page + 1);
    search.oninput = () => loadPage(1, 200);
  }
}
