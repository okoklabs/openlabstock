const connectionLabels = {
  online: '服务器已连接',
  unreachable: '服务器未连接',
  serverBusy: '服务器暂时不可用',
  unauthorized: '同步已暂停',
  attention: '服务器同步异常',
  checking: '正在检查服务器连接',
};

export type WarehouseSyncProgress = {
  memberAccessPending?: boolean;
  connection?: keyof typeof connectionLabels;
  retryInSeconds?: number | null;
  pending?: number;
  conflict?: number;
  inventoryUnitSync?: boolean | null;
};

export const warehouseQueuedReceipt = '已在本机保存。上传进度见同步状态，请勿重复登记。';

export function memberLoginAdvice(status: WarehouseSyncProgress) {
  if (status.connection === 'unreachable') return '当前离线。最近 24 小时内在这里登录过，可用原密码登记。也可以刷卡或扫个人码。';
  if (status.memberAccessPending && status.connection === 'online') {
    return '尚未收到成员登录信息。可先刷已绑定的卡，若持续出现请管理员核对服务器版本。';
  }
  return '';
}
export const warehouseStatusUnavailable = '暂时无法读取本机同步状态，正在自动重试。';

export function warehouseInventoryScope(supported?: boolean | null) {
  if (supported === false) return '只同步按总数量登记的耗材。按批次、单件或格位管理的物品，请在库存服务器上登记。';
  if (supported === true) return '同步按总数量登记的耗材和库存单元（批次、单件、格位）。服务器既有流水不下载到本机。';
  return '服务器未说明是否同步库存单元。按批次、单件或格位登记前，请先在库存服务器上核对。';
}

export function warehouseSyncAdvice(status: WarehouseSyncProgress, inReview = false) {
  if (status.connection === 'unauthorized') {
    return inReview ? '服务器拒绝连接。请返回工作台，在「仓库同步」核对配对信息并测试连接。'
      : '服务器拒绝连接。请核对登记机配对信息，再点「测试连接」。';
  }
  if (status.connection === 'online' || status.connection === 'checking') {
    if (status.conflict) return inReview ? '' : '请核对原单。相关登记会等待，其他耗材可继续同步。';
    return status.pending ? '登记已在本机保存，等待服务器确认。请勿重复登记。' : '断网仍可登记，重连后自动上传。';
  }
  const retry = status.retryInSeconds ? `约 ${status.retryInSeconds} 秒后自动重试连接。` : '系统会自动重试连接。';
  const followUp = status.connection === 'attention' ? '若持续失败，请核对服务器地址和版本。'
    : inReview ? '' : '可继续在本机登记。';
  return retry + followUp;
}

export function warehouseSyncParts(status: WarehouseSyncProgress, detailed = false) {
  const parts: string[] = [];
  const online = status.connection === 'online';
  // A successful connection doesn't acknowledge a queued operation.
  if (detailed || !online) parts.push(connectionLabels[status.connection ?? 'checking']);
  if (status.conflict) parts.push(`${status.conflict} 笔需管理员核对`);
  if (status.pending) parts.push(`${status.pending} 笔待上传`);
  if (!parts.length) return [status.pending === 0 && status.conflict === 0 ? '登记已同步' : connectionLabels.online];
  return parts;
}

export function warehouseSyncSummary(status: WarehouseSyncProgress) {
  return warehouseSyncParts(status).join(' · ');
}
