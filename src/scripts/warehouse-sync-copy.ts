const connectionLabels = {
  online: '服务器已连接',
  unreachable: '暂时连不上服务器',
  serverBusy: '服务器暂时不可用',
  unauthorized: '服务器拒绝连接，已暂停',
  attention: '服务器同步异常',
  checking: '正在检查服务器连接',
};

export type WarehouseSyncProgress = {
  connection?: keyof typeof connectionLabels;
  retryInSeconds?: number | null;
  pending?: number;
  conflict?: number;
  inventoryUnitSync?: boolean | null;
};

export const warehouseQueuedReceipt = '已保存在这台电脑，等待服务器确认，无需重复登记。';
export const warehouseStatusUnavailable = '暂时无法读取本机同步状态，正在自动重试。';

export function warehouseInventoryScope(supported?: boolean | null) {
  if (supported === false) return '只同步按总数量登记的耗材。按批次、单件或格位管理的物品，请在库存服务器上登记。';
  if (supported === true) return '同步按总数量登记的耗材和库存单元（批次、单件、格位）。服务器既有流水不下载到本机。';
  return '服务器未说明是否同步库存单元。按批次、单件或格位登记前，请先在库存服务器上核对。';
}

export function warehouseSyncAdvice(status: WarehouseSyncProgress, inReview = false) {
  const review = inReview ? '' : '请先核对未同步的登记。关联的登记会等待，连接正常时其他耗材可继续同步。';
  if (status.connection === 'unauthorized') {
    const reconnect = inReview ? '请返回工作台，打开「仓库同步」核对配对信息，再点「测试连接」。'
      : '请核对登记机配对信息，再点「测试连接」。';
    return status.conflict ? review + reconnect : reconnect;
  }
  if (status.connection === 'online' || status.connection === 'checking') {
    return status.conflict ? review : '断网时登记保存在这台电脑，恢复连接后自动同步。';
  }
  const retry = status.retryInSeconds ? `约 ${status.retryInSeconds} 秒后自动重试连接。` : '系统会自动重试连接。';
  const followUp = status.connection === 'attention' ? '若持续失败，请核对服务器地址和版本。'
    : inReview && status.conflict ? '' : '本机登记已保留，无需重复提交。';
  return (status.conflict ? review : '') + retry + followUp;
}

export function warehouseSyncParts(status: WarehouseSyncProgress, showZeroCounts = false) {
  const parts = [connectionLabels[status.connection ?? 'checking']];
  if (showZeroCounts || status.pending) parts.push(`待同步 ${status.pending ?? 0} 笔`);
  if (status.conflict) parts.push(`需管理员核对 ${status.conflict} 笔`);
  return parts;
}

export function warehouseSyncSummary(status: WarehouseSyncProgress, showZeroCounts = false) {
  return warehouseSyncParts(status, showZeroCounts).join(' · ');
}
