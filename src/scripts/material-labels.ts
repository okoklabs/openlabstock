import { renderLabel, type MaterialLabelSize } from './label-renderer';
import { labelContent } from './label-template.mjs';
import { setupLabelTemplates } from './label-controls';
import { $, $$ } from './ui';
import { createInventoryUnitQrPayload, createMaterialQrPayload } from './material-qr.mjs';
import type { Material, InventoryUnit } from './inventory-types';

type LabelControls = {
  getState(): { pairedTerminal?: boolean; labelOrigin?: string; user: { id: string }; materials: Material[]; settings: { appName: string } } | null;
  isTeamWorkspace(): boolean;
  openModal(modal: Element | null): void;
  materialQrModal: Element | null;
  batchLabelModal: Element | null;
  formatNumber(value: number): string;
  toast(message: string): void;
};

type MaterialLabelSizeKey = '40x25' | '50x30' | '70x40' | '86x54' | 'custom';
const materialLabelPresetDimensions: Record<Exclude<MaterialLabelSizeKey, 'custom'>, [number, number]> = {
  '40x25': [40, 25],
  '50x30': [50, 30],
  '70x40': [70, 40],
  '86x54': [86, 54],
};
const clamp = (value: number, minimum: number, maximum: number) => Math.min(maximum, Math.max(minimum, value));
const materialLabelSize = (key: string, width: number, height: number): MaterialLabelSize => ({
  key,
  width,
  height,
  padding: clamp(height * 0.08, 1.75, 4),
  gap: clamp(height * 0.073, 1.6, 4),
  titleSize: clamp(height * 0.103, 2.4, 4.4),
  brandSize: clamp(height * 0.06, 1.45, 2.4),
  metaSize: clamp(height * 0.06, 1.45, 2.5),
  idSize: clamp(height * 0.045, 1.1, 1.8),
});

function selectedLabelSize(selectSelector: string, widthSelector: string, heightSelector: string) {
  const key = $<HTMLSelectElement>(selectSelector)?.value as MaterialLabelSizeKey | undefined;
  if (key !== 'custom') {
    const presetKey = key && key in materialLabelPresetDimensions ? key as Exclude<MaterialLabelSizeKey, 'custom'> : '86x54';
    const [width, height] = materialLabelPresetDimensions[presetKey];
    return materialLabelSize(presetKey, width, height);
  }
  const widthInput = $<HTMLInputElement>(widthSelector);
  const heightInput = $<HTMLInputElement>(heightSelector);
  const width = Number(widthInput?.value);
  const height = Number(heightInput?.value);
  if (!widthInput?.checkValidity() || !heightInput?.checkValidity() || !Number.isFinite(width) || !Number.isFinite(height)) {
    throw new Error('自定义标签宽度应为 35–120 mm，高度应为 22–80 mm');
  }
  if (width / height < 1.4) throw new Error('自定义标签需要横向排版，宽度至少应为高度的 1.4 倍');
  const formatDimension = (value: number) => Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, '');
  return materialLabelSize(`${formatDimension(width)}x${formatDimension(height)}`, width, height);
}

function selectedMaterialLabelSize() {
  return selectedLabelSize('[data-material-label-size]', '[data-custom-label-width]', '[data-custom-label-height]');
}

function selectedBatchLabelSize() {
  return selectedLabelSize('[data-batch-label-size]', '[data-batch-label-width]', '[data-batch-label-height]');
}

function applyMaterialLabelPreviewSize(size: MaterialLabelSize) {
  const preview = $<HTMLElement>('[data-material-label-preview]');
  if (!preview) return;
  preview.dataset.labelSize = size.key;
  preview.style.setProperty('--label-aspect', `${size.width} / ${size.height}`);
  preview.style.setProperty('--label-preview-natural-width', `${Math.min(540, 340 * size.width / size.height)}px`);
}

function setMaterialLabelStatus(message: string, warning = false) {
  const status = $('[data-material-label-status]');
  if (!status) return;
  status.textContent = message;
  status.classList.toggle('warning', warning);
}

function materialPrintLayout() {
  return $<HTMLSelectElement>('[data-material-print-layout]')?.value === 'a4' ? 'a4' : 'single';
}

function selectedMaterialPrintCopies() {
  const input = $<HTMLInputElement>('[data-material-print-copies]');
  const copies = Number(input?.value);
  if (!input?.checkValidity() || !Number.isInteger(copies)) throw new Error('A4 打印份数应为 1–100 的整数');
  return copies;
}

function a4MaterialLabelLayout(size: MaterialLabelSize) {
  const contentWidth = 190;
  const contentHeight = 277;
  const gap = 3;
  const columns = Math.max(1, Math.floor((contentWidth + gap) / (size.width + gap)));
  const rows = Math.max(1, Math.floor((contentHeight + gap) / (size.height + gap)));
  return { columns, rows, perPage: columns * rows, gap, contentWidth, contentHeight };
}

function syncMaterialPrintControls(size: MaterialLabelSize | null) {
  const a4 = materialPrintLayout() === 'a4';
  $('[data-material-sheet-options]')?.toggleAttribute('hidden', !a4);
  const status = $('[data-material-sheet-status]');
  let valid = true;
  if (a4) {
    try {
      const copies = selectedMaterialPrintCopies();
      if (size && status) {
        const layout = a4MaterialLabelLayout(size);
        const pages = Math.ceil(copies / layout.perPage);
        status.textContent = `A4 纵向每行 ${layout.columns} 个、每页最多 ${layout.perPage} 个；本次打印 ${copies} 个，共 ${pages} 页。`;
      }
    } catch (failure) {
      valid = false;
      if (status) status.textContent = (failure as Error).message;
    }
  }
  return valid;
}

function downloadDataUrl(dataUrl: string, filename: string) {
  const link = document.createElement('a');
  link.href = dataUrl;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
}

function safeMaterialFilename(name: string) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || '耗材';
}

function createPrintImage(dataUrl: string, className: string) {
  const image = document.createElement('img');
  image.className = className;
  image.src = dataUrl;
  image.alt = '';
  return image;
}

function prepareA4MaterialPrintLabels(dataUrls: string[], size: MaterialLabelSize, cutLines: boolean) {
  const root = $<HTMLElement>('[data-material-label-print-root]');
  if (!root) throw new Error('打印标签区域不可用');
  const layout = a4MaterialLabelLayout(size);
  root.replaceChildren();
  root.dataset.printLayout = 'a4';
  root.dataset.cutLines = String(cutLines);
  root.style.setProperty('--print-label-width', `${size.width}mm`);
  root.style.setProperty('--print-label-height', `${size.height}mm`);
  root.style.setProperty('--print-sheet-columns', String(layout.columns));
  root.style.setProperty('--print-sheet-gap', `${layout.gap}mm`);
  const images: HTMLImageElement[] = [];
  for (let offset = 0; offset < dataUrls.length; offset += layout.perPage) {
    const sheet = document.createElement('section');
    sheet.className = 'print-material-sheet';
    dataUrls.slice(offset, offset + layout.perPage).forEach((dataUrl) => {
      const cell = document.createElement('div');
      cell.className = 'print-material-sheet-cell';
      const image = createPrintImage(dataUrl, 'print-material-sheet-label');
      images.push(image);
      cell.append(image);
      sheet.append(cell);
    });
    root.append(sheet);
  }
  return { images, pageRule: '@page { size: A4 portrait; margin: 10mm; }' };
}

function prepareMaterialPrintLabel(dataUrl: string, size: MaterialLabelSize) {
  const root = $<HTMLElement>('[data-material-label-print-root]');
  if (!root) throw new Error('打印标签区域不可用');
  if (materialPrintLayout() === 'single') {
    root.replaceChildren();
    root.dataset.printLayout = 'single';
    root.dataset.cutLines = 'false';
    root.style.setProperty('--print-label-width', `${size.width}mm`);
    root.style.setProperty('--print-label-height', `${size.height}mm`);
    const image = createPrintImage(dataUrl, 'print-material-label-image');
    root.append(image);
    return { images: [image], pageRule: `@page { size: ${size.width}mm ${size.height}mm; margin: 0; }` };
  }
  const copies = selectedMaterialPrintCopies();
  const cutLines = $<HTMLInputElement>('[data-material-cut-lines]')?.checked ?? true;
  return prepareA4MaterialPrintLabels(Array.from({ length: copies }, () => dataUrl), size, cutLines);
}

function finishLabelPrint() {
  window.removeEventListener('afterprint', finishLabelPrint);
  document.body.classList.remove('printing-material-label');
  document.head.querySelector('[data-material-print-page-style]')?.remove();
}

async function printMaterialImages({ images, pageRule }: { images: HTMLImageElement[]; pageRule: string }) {
  await Promise.all(images.map((image) => image.decode()));
  // An empty template style can disappear during bundling. Scope the page
  // size to this job, including browsers that return before the dialog closes.
  finishLabelPrint();
  const style = document.createElement('style');
  style.dataset.materialPrintPageStyle = '';
  style.textContent = pageRule;
  document.head.append(style);
  document.body.classList.add('printing-material-label');
  window.addEventListener('afterprint', finishLabelPrint, { once: true });
  try {
    window.print();
  } catch (error) {
    finishLabelPrint();
    throw error;
  }
}

export function setupMaterialLabels({
  getState, isTeamWorkspace, openModal, materialQrModal, batchLabelModal, formatNumber, toast,
}: LabelControls) {
  let qrMaterialTargetId = '';
  let qrInventoryUnitTarget: InventoryUnit | null = null;
  let qrMaterialDataUrl = '';
  const batchLabelSelectedIds = new Set<string>();
  let materialLabelPreviewGeneration = 0;
  let materialLabelPreviewTimer = 0;
  let materialLabelPreviewDataUrl = '';
  let materialLabelPreviewSignature = '';

  function clearMaterialQr() {
    const unitId = qrInventoryUnitTarget?.id ?? '';
    window.clearTimeout(materialLabelPreviewTimer);
    materialLabelPreviewGeneration += 1;
    qrInventoryUnitTarget = null;
    qrMaterialTargetId = '';
    qrMaterialDataUrl = '';
    materialLabelPreviewDataUrl = '';
    materialLabelPreviewSignature = '';
    return unitId;
  }

  // Labels are opened on a different device. Use only the authenticated
  // receiver origin, never the sync endpoint, device credentials or current query.
  function labelAddress() {
    const state = getState();
    const paired = state?.pairedTerminal && state.labelOrigin;
    const receiver = paired ? new URL(paired) : null;
    const remote = receiver?.protocol === 'https:' ? receiver : null;
    const address = remote ?? window.location;
    const local = /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/i.test(address.hostname);
    return {
      href: remote ? remote.origin + '/' : window.location.href,
      notice: local ? '此标签使用本机地址，只能在这台电脑扫码登记。'
        : remote ? `手机扫码打开 ${remote.host}，登录实验室账号后再登记。登记机也可扫码。` : '',
      instruction: local ? '本机扫码登记' : remote || isTeamWorkspace() ? '微信扫一扫' : '扫码登记入库或出库',
    };
  }

  async function openMaterialQr(materialId: string, unit: InventoryUnit | null = null) {
    const material = getState()?.materials.find((candidate) => candidate.id === materialId);
    if (!material) return;
    clearMaterialQr();
    templates.load(getState()!.user.id, Boolean(unit));
    qrInventoryUnitTarget = unit;
    qrMaterialTargetId = material.id;
    const generation = materialLabelPreviewGeneration;
    const title = $('[data-material-qr-title]') ?? $('#material-qr-title');
    const subtitle = $('[data-material-qr-subtitle]') ?? $('#material-qr-title')?.nextElementSibling;
    if (unit) {
      if (title) title.textContent = `${material.name} · ${unit.displayLabel}`;
      if (subtitle) subtitle.textContent = isTeamWorkspace()
        ? '扫码查看此库存单元的明细'
        : '此二维码定位到具体库存单元，扫码后仍需确认登记内容';
    } else {
      if (title) title.textContent = `${material.name} 标签输出`;
      if (subtitle) subtitle.textContent = '预览、下载与打印使用同一版式，可选择预设或自定义尺寸';
    }
    const { notice } = labelAddress();
    if (subtitle && notice) subtitle.textContent = notice;
    $$<HTMLButtonElement>('[data-print-material-qr], [data-download-material-qr], [data-download-material-label]').forEach((button) => { button.disabled = true; });
    const image = $<HTMLImageElement>('[data-material-label-preview-image]');
    const loading = $('[data-material-label-preview-loading]');
    if (image) {
      image.hidden = true;
      image.removeAttribute('src');
    }
    if (loading) {
      loading.textContent = '正在生成二维码';
      loading.removeAttribute('hidden');
    }
    syncMaterialLabelControls(false);
    openModal(materialQrModal);
    try {
      const dataUrl = await createMaterialQrDataUrl(material.id, unit);
      if (generation !== materialLabelPreviewGeneration) return;
      qrMaterialDataUrl = dataUrl;
      syncMaterialLabelControls(true);
      await renderMaterialLabelPreview();
    } catch {
      if (loading && generation === materialLabelPreviewGeneration) loading.textContent = '二维码生成失败，请关闭后重试';
    }
  }

  async function createMaterialQrDataUrl(materialId: string, unit: InventoryUnit | null = null) {
    const QRCode = await import('qrcode');
    const { href } = labelAddress();
    const payload = unit
      ? createInventoryUnitQrPayload(unit.id, href)
      : createMaterialQrPayload(materialId, href);
    return QRCode.toDataURL(payload, {
      width: 640,
      margin: 3,
      errorCorrectionLevel: 'M',
      color: { dark: '#10251f', light: '#ffffff' },
    });
  }

  const templates = setupLabelTemplates(() => {
    if (qrMaterialTargetId) refreshLabelSize();
    else syncBatchLabelControls();
  });

  function contentFor(material: Material, unit: InventoryUnit | null, template = templates.current()) {
    const { instruction } = labelAddress();
    return labelContent(template, material, unit, getState()?.settings.appName || 'OpenLabStock', instruction);
  }

  function materialLabelSignature(material: Material, size: MaterialLabelSize) {
    return JSON.stringify([material.id, qrInventoryUnitTarget?.id, size.width, size.height, contentFor(material, qrInventoryUnitTarget)]);
  }

  function syncMaterialLabelControls(qrReady = Boolean(qrMaterialDataUrl)) {
    const select = $<HTMLSelectElement>('[data-material-label-size]');
    const custom = select?.value === 'custom';
    $('[data-custom-label-size]')?.toggleAttribute('hidden', !custom);
    let size: MaterialLabelSize | null = null;
    try {
      size = selectedMaterialLabelSize();
      applyMaterialLabelPreviewSize(size);
      const compact = size.width < 40 || size.height < 25;
      setMaterialLabelStatus(compact
        ? '此尺寸小于推荐的 40 × 25 mm，文字可能截短；更小标签建议使用纯二维码。'
        : '内容会按标签尺寸自动缩放。打印时选择“实际大小”或 100%，并关闭页眉和页脚。', compact);
    } catch (failure) {
      setMaterialLabelStatus((failure as Error).message, true);
    }
    const labelReady = qrReady && Boolean(size);
    const printReady = syncMaterialPrintControls(size);
    const qrButton = $<HTMLButtonElement>('[data-download-material-qr]');
    if (qrButton) qrButton.disabled = !qrReady;
    const labelButton = $<HTMLButtonElement>('[data-download-material-label]');
    if (labelButton) labelButton.disabled = !labelReady;
    const printButton = $<HTMLButtonElement>('[data-print-material-qr]');
    if (printButton) printButton.disabled = !labelReady || !printReady;
    return size;
  }

  function scheduleMaterialLabelPreview() {
    window.clearTimeout(materialLabelPreviewTimer);
    materialLabelPreviewTimer = window.setTimeout(() => void renderMaterialLabelPreview(), 120);
  }

  async function renderMaterialLabelPreview() {
    const material = getState()?.materials.find((candidate) => candidate.id === qrMaterialTargetId);
    const image = $<HTMLImageElement>('[data-material-label-preview-image]');
    const loading = $('[data-material-label-preview-loading]');
    if (!material || !image || !loading || !qrMaterialDataUrl) return;
    const generation = ++materialLabelPreviewGeneration;
    image.hidden = true;
    loading.textContent = '正在生成标签预览';
    loading.removeAttribute('hidden');
    try {
      const size = selectedMaterialLabelSize();
      applyMaterialLabelPreviewSize(size);
      const dataUrl = await renderLabel(size, qrMaterialDataUrl, contentFor(material, qrInventoryUnitTarget));
      if (generation !== materialLabelPreviewGeneration || material.id !== qrMaterialTargetId) return;
      materialLabelPreviewDataUrl = dataUrl;
      materialLabelPreviewSignature = materialLabelSignature(material, size);
      image.src = dataUrl;
      image.alt = `${material.name} 的 ${size.width} × ${size.height} mm 标签预览`;
      image.hidden = false;
      loading.setAttribute('hidden', '');
    } catch (failure) {
      if (generation !== materialLabelPreviewGeneration) return;
      loading.textContent = (failure as Error).message || '标签预览生成失败';
    }
  }

  async function materialLabelDataUrl(material: Material, size: MaterialLabelSize) {
    const signature = materialLabelSignature(material, size);
    if (materialLabelPreviewDataUrl && materialLabelPreviewSignature === signature) return materialLabelPreviewDataUrl;
    const dataUrl = await renderLabel(size, qrMaterialDataUrl, contentFor(material, qrInventoryUnitTarget));
    materialLabelPreviewDataUrl = dataUrl;
    materialLabelPreviewSignature = signature;
    return dataUrl;
  }

  function materialStockLabel(material: Material) {
    return material.trackingMode === 'quantity'
      ? `当前 ${formatNumber(material.quantity)} ${material.unit}`
      : `开放可用 ${formatNumber(material.availableQuantity)} / 总数 ${formatNumber(material.quantity)} ${material.unit}`;
  }

  function batchLabelMaterials() {
    return getState()?.materials
      .filter((material) => material.active)
      .sort((left, right) => left.name.localeCompare(right.name, 'zh-CN', { numeric: true, sensitivity: 'base' })) ?? [];
  }

  function visibleBatchLabelMaterials() {
    const query = $<HTMLInputElement>('[data-batch-label-search]')?.value.trim().toLowerCase() ?? '';
    return batchLabelMaterials().filter((material) => !query || `${material.name} ${material.category} ${material.spec}`.toLowerCase().includes(query));
  }

  function selectedBatchLabelCopies() {
    const input = $<HTMLInputElement>('[data-batch-label-copies]');
    const copies = Number(input?.value);
    if (!input?.checkValidity() || !Number.isInteger(copies)) throw new Error('每种打印份数应为 1–10 的整数');
    return copies;
  }

  function syncBatchLabelControls() {
    const sizeSelect = $<HTMLSelectElement>('[data-batch-label-size]');
    $('[data-batch-custom-label-size]')?.toggleAttribute('hidden', sizeSelect?.value !== 'custom');
    const selectedCount = batchLabelSelectedIds.size;
    const selectedCountNode = $('[data-batch-label-selected-count]');
    if (selectedCountNode) selectedCountNode.textContent = `已选 ${selectedCount} 种`;
    const status = $('[data-batch-label-status]');
    const printButton = $<HTMLButtonElement>('[data-print-batch-labels]');
    let valid = selectedCount > 0;
    try {
      const size = selectedBatchLabelSize();
      const copies = selectedBatchLabelCopies();
      const total = selectedCount * copies;
      const layout = a4MaterialLabelLayout(size);
      const pages = total ? Math.ceil(total / layout.perPage) : 0;
      if (total > 100) throw new Error(`本次共 ${total} 张，超过 100 张上限；请减少耗材或每种份数`);
      if (status) status.textContent = selectedCount
        ? `共 ${total} 张，每页最多 ${layout.perPage} 张，预计使用 ${pages} 页 A4 纸。`
        : `每页最多 ${layout.perPage} 张；请选择至少一种耗材。`;
    } catch (failure) {
      valid = false;
      if (status) status.textContent = (failure as Error).message;
    }
    status?.classList.toggle('warning', !valid && selectedCount > 0);
    if (printButton) printButton.disabled = !valid || printButton.classList.contains('is-loading');
    return valid;
  }

  function renderBatchLabelMaterials() {
    const list = $('[data-batch-label-list]');
    if (!list) return;
    const availableIds = new Set(batchLabelMaterials().map((material) => material.id));
    [...batchLabelSelectedIds].forEach((id) => {
      if (!availableIds.has(id)) batchLabelSelectedIds.delete(id);
    });
    const materials = visibleBatchLabelMaterials();
    const fragment = document.createDocumentFragment();
    materials.forEach((material) => {
      const row = document.createElement('label');
      row.className = 'batch-label-row';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = batchLabelSelectedIds.has(material.id);
      checkbox.dataset.batchLabelMaterial = material.id;
      checkbox.setAttribute('aria-label', `选择 ${material.name}`);
      const copy = document.createElement('span');
      const name = document.createElement('strong');
      name.textContent = material.name;
      const meta = document.createElement('small');
      meta.textContent = `${material.category}${material.spec ? ` · ${material.spec}` : ''} · ${materialStockLabel(material)}`;
      copy.append(name, meta);
      row.append(checkbox, copy);
      fragment.append(row);
    });
    if (!materials.length) {
      const empty = document.createElement('p');
      empty.className = 'batch-label-empty';
      empty.textContent = '没有符合条件的使用中耗材';
      fragment.append(empty);
    }
    list.replaceChildren(fragment);
    const visibleCount = $('[data-batch-label-visible-count]');
    if (visibleCount) visibleCount.textContent = `${materials.length} 种可选耗材`;
    syncBatchLabelControls();
  }

  function openBatchLabels() {
    const state = getState();
    if (!state) return;
    templates.load(state.user.id);
    const subtitle = $('#batch-label-title')?.nextElementSibling;
    if (subtitle) subtitle.textContent = labelAddress().notice || '选择多个不同耗材，按选择顺序自动混排和分页';
    batchLabelSelectedIds.clear();
    const search = $<HTMLInputElement>('[data-batch-label-search]');
    if (search) search.value = '';
    renderBatchLabelMaterials();
    const list = $('[data-batch-label-list]');
    if (list) list.scrollTop = 0;
    openModal(batchLabelModal);
  }

  $<HTMLButtonElement>('[data-open-batch-labels]')?.addEventListener('click', openBatchLabels);
  $<HTMLInputElement>('[data-batch-label-search]')?.addEventListener('input', renderBatchLabelMaterials);
  $<HTMLElement>('[data-batch-label-list]')?.addEventListener('change', (event) => {
    const checkbox = (event.target as Element).closest<HTMLInputElement>('[data-batch-label-material]');
    const materialId = checkbox?.dataset.batchLabelMaterial;
    if (!checkbox || !materialId) return;
    if (checkbox.checked) batchLabelSelectedIds.add(materialId);
    else batchLabelSelectedIds.delete(materialId);
    syncBatchLabelControls();
  });
  $<HTMLButtonElement>('[data-batch-select-visible]')?.addEventListener('click', () => {
    visibleBatchLabelMaterials().forEach((material) => batchLabelSelectedIds.add(material.id));
    renderBatchLabelMaterials();
  });
  $<HTMLButtonElement>('[data-batch-clear-labels]')?.addEventListener('click', () => {
    batchLabelSelectedIds.clear();
    renderBatchLabelMaterials();
  });
  $<HTMLSelectElement>('[data-batch-label-size]')?.addEventListener('change', syncBatchLabelControls);
  $$<HTMLInputElement>('[data-batch-label-width], [data-batch-label-height], [data-batch-label-copies]').forEach((input) => input.addEventListener('input', syncBatchLabelControls));
  $<HTMLButtonElement>('[data-print-batch-labels]')?.addEventListener('click', async (event) => {
    if (!getState() || !syncBatchLabelControls()) return;
    const button = event.currentTarget as HTMLButtonElement;
    const buttonText = $('[data-print-batch-labels-text]', button);
    const selectedMaterials = [...batchLabelSelectedIds]
      .map((id) => getState()?.materials.find((material) => material.id === id && material.active))
      .filter((material): material is Material => Boolean(material));
    button.disabled = true;
    button.classList.add('is-loading');
    try {
      const size = selectedBatchLabelSize();
      const copies = selectedBatchLabelCopies();
      const template = templates.current();
      const cutLines = $<HTMLInputElement>('[data-batch-cut-lines]')?.checked ?? true;
      const userId = getState()?.user.id;
      const dataUrls: string[] = [];
      for (let index = 0; index < selectedMaterials.length; index += 1) {
        const material = selectedMaterials[index];
        if (buttonText) buttonText.textContent = `正在生成 ${index + 1} / ${selectedMaterials.length}`;
        const qrDataUrl = await createMaterialQrDataUrl(material.id);
        const labelDataUrl = await renderLabel(size, qrDataUrl, contentFor(material, null, template));
        if (!batchLabelModal?.classList.contains('open') || getState()?.user.id !== userId) return;
        for (let copy = 0; copy < copies; copy += 1) dataUrls.push(labelDataUrl);
      }
      await printMaterialImages(prepareA4MaterialPrintLabels(dataUrls, size, cutLines));
    } catch (failure) {
      document.body.classList.remove('printing-material-label');
      toast((failure as Error).message || '无法生成批量标签');
    } finally {
      button.classList.remove('is-loading');
      if (buttonText) buttonText.textContent = '打印所选标签';
      syncBatchLabelControls();
    }
  });

  $<HTMLButtonElement>('[data-download-material-qr]')?.addEventListener('click', () => {
    const material = getState()?.materials.find((candidate) => candidate.id === qrMaterialTargetId);
    if (!material || !qrMaterialDataUrl) return toast('二维码仍在生成，请稍后重试');
    const unitSuffix = qrInventoryUnitTarget ? `-${safeMaterialFilename(qrInventoryUnitTarget.displayLabel)}` : '';
    downloadDataUrl(qrMaterialDataUrl, `${safeMaterialFilename(material.name)}${unitSuffix}-二维码.png`);
  });
  $<HTMLButtonElement>('[data-download-material-label]')?.addEventListener('click', async (event) => {
    const material = getState()?.materials.find((candidate) => candidate.id === qrMaterialTargetId);
    if (!material || !qrMaterialDataUrl) return toast('二维码仍在生成，请稍后重试');
    const button = event.currentTarget as HTMLButtonElement;
    button.disabled = true;
    try {
      const size = selectedMaterialLabelSize();
      const unitSuffix = qrInventoryUnitTarget ? `-${safeMaterialFilename(qrInventoryUnitTarget.displayLabel)}` : '';
      downloadDataUrl(await materialLabelDataUrl(material, size), `${safeMaterialFilename(material.name)}${unitSuffix}-标签-${size.key}mm.png`);
    } catch (failure) {
      toast((failure as Error).message || '标签 PNG 生成失败');
    } finally {
      button.disabled = false;
    }
  });
  function refreshLabelSize() {
    if (qrMaterialDataUrl) materialLabelPreviewGeneration += 1;
    materialLabelPreviewDataUrl = '';
    materialLabelPreviewSignature = '';
    syncMaterialLabelControls();
    scheduleMaterialLabelPreview();
  }
  $<HTMLSelectElement>('[data-material-label-size]')?.addEventListener('change', refreshLabelSize);
  $$<HTMLInputElement>('[data-custom-label-width], [data-custom-label-height]').forEach((input) => input.addEventListener('input', refreshLabelSize));
  $<HTMLSelectElement>('[data-material-print-layout]')?.addEventListener('change', () => syncMaterialLabelControls());
  $<HTMLInputElement>('[data-material-print-copies]')?.addEventListener('input', () => syncMaterialLabelControls());
  $<HTMLButtonElement>('[data-print-material-qr]')?.addEventListener('click', async () => {
    const material = getState()?.materials.find((candidate) => candidate.id === qrMaterialTargetId);
    if (!material || !qrMaterialDataUrl) return toast('二维码仍在生成，请稍后重试');
    try {
      const size = selectedMaterialLabelSize();
      await printMaterialImages(prepareMaterialPrintLabel(await materialLabelDataUrl(material, size), size));
    } catch (failure) {
      document.body.classList.remove('printing-material-label');
      toast((failure as Error).message || '无法打开打印选项');
    }
  });

  return { openMaterialQr, clearMaterialQr };
}
