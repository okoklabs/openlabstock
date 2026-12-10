const connectionLabels = {
  online: '服务器已连接',
  unreachable: '暂时连不上服务器',
  attention: '服务器同步异常',
  checking: '正在检查服务器连接',
};

export type WarehouseSyncProgress = {
  connection?: keyof typeof connectionLabels;
  pending?: number;
  conflict?: number;
};

export const warehouseQueuedReceipt = '已保存在这台电脑，等待自动同步到服务器。';

export function warehouseSyncSummary(status: WarehouseSyncProgress, showZeroCounts = false) {
  const parts = [connectionLabels[status.connection ?? 'checking']];
  if (showZeroCounts || status.pending) parts.push(`待同步 ${status.pending ?? 0} 笔`);
  if (status.conflict) parts.push(`需管理员核对 ${status.conflict} 笔`);
  return parts.join(' · ');
}
