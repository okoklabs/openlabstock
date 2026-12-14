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
};

export const warehouseQueuedReceipt = '已保存在这台电脑，等待自动同步到服务器。';

export function warehouseSyncAdvice(status: WarehouseSyncProgress) {
  if (status.connection === 'unauthorized') return '请核对登记机配对信息，再点“测试连接”恢复同步。';
  if (status.connection === 'online' || status.connection === 'checking') {
    return status.conflict ? '请先核对未同步的登记，后续记录会按顺序上传。' : '断网时登记保存在这台电脑，恢复连接后自动同步。';
  }
  const retry = status.retryInSeconds ? `约 ${status.retryInSeconds} 秒后自动重试。` : '系统会自动重试。';
  return status.connection === 'attention' ? retry + '若持续失败，请核对服务器地址和版本。' : retry + '本机登记已保留，无需重复提交。';
}

export function warehouseSyncSummary(status: WarehouseSyncProgress, showZeroCounts = false) {
  const parts = [connectionLabels[status.connection ?? 'checking']];
  if (showZeroCounts || status.pending) parts.push(`待同步 ${status.pending ?? 0} 笔`);
  if (status.conflict) parts.push(`需管理员核对 ${status.conflict} 笔`);
  return parts.join(' · ');
}
