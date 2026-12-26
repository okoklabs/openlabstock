export type ProtectionStatus = {
  kind: 'service' | 'folder' | 'offsite' | 'local' | 'manual';
  location: string;
  issue: string;
  observedAt: string;
  snapshotAt?: string;
  verifiedSnapshotAt?: string;
  verifiedAt?: string;
  copyAt?: string;
  checkedAt?: string;
  running?: boolean;
  canRetry?: boolean;
  warehouseRecovery?: boolean;
};

const faults: Record<string, [string, string]> = {
  backup: ['自动备份失败', '检查磁盘空间和备份目录权限，保留上次通过的备份。'],
  copy: ['副本未送达', '检查网络和异地存储，恢复连接后重新复制。'],
  full: ['副本空间不足', '请扩容或释放目标磁盘空间，保留已验证的备份。'],
  drive: ['副本目录不可用', '接回原磁盘或恢复网络挂载，并检查写入权限。'],
  settings: ['副本设置不可用', '请检查设置文件，重新选择受控目录。'],
  owner: ['账本所有者已变更', '请由新所有者重新指定副本位置。'],
  integrity: ['副本校验失败', '保留故障副本，更换可靠的存储位置后重新备份。'],
  verify: ['还不能确认这份备份能否恢复', '检查没有改动当前账本。请保留原备份，点击「立即备份」再试。'],
  stale: ['备份或验证已过期', '请检查自动任务是否停运，重新备份并验证。'],
  unchecked: ['尚未验证当前备份', '请等待自动检查，或由所有者手动触发验证。'],
  missing: ['暂无可用的自动备份', '首次备份前建议先完成账本设置。'],
  report: ['无法确认保护状态', '检查服务连接和验证回执，稍后刷新。'],
};

function lossWindow(ms: number) {
  const minutes = Math.ceil(ms / 60000);
  if (minutes < 1) return '不足 1 分钟';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return [(h ? h + ' 小时' : ''), (m ? m + ' 分钟' : '')].filter(Boolean).join(' ');
}

export function presentProtection(report: ProtectionStatus | null, team: boolean, owner: boolean, windows: boolean) {
  const hosted = team || report?.kind === 'service';
  const issue = report?.issue ?? 'report';
  const age = Date.parse(report?.observedAt ?? '') - Date.parse(report?.verifiedSnapshotAt ?? '');
  const running = Boolean(report?.running);
  const verified = !issue && !running && age >= 0 && Boolean(report?.verifiedAt)
    && report?.verifiedSnapshotAt === report?.snapshotAt;
  const device = windows ? '本机' : '服务器';
  const place = hosted ? '平台加密异地存储' : ({
    folder: device + '和指定文件夹', local: device, offsite: device + '和指定异地存储', manual: '服务器备份目录',
  } as Record<string, string>)[report?.kind ?? ''] ?? '暂时无法读取';
  const scope = hosted ? '平台统一管理备份。如需恢复，请联系平台支持。'
    : report?.kind === 'manual' ? '备份计划由服务器管理员管理。'
    : '应用运行时每天自动备份，' + device + '保留 14 天。';
  let status = hosted ? '平台已自动备份' : '数据已自动备份';
  let advice = verified && report?.warehouseRecovery
    ? '备份副本已成功打开。恢复前还要核对待上传的登记和服务器记录。' : '';
  let result = '已通过';
  let attention = false;
  if (running) {
    status = '正在备份或验证';
    advice = '可以继续工作，完成后这里会自动更新。';
    result = '进行中';
  } else if (!verified) {
    result = '尚未确认';
    if (issue === 'unconfigured') {
      status = hosted ? '平台暂未提供验证记录' : '自动验证尚未启用';
      advice = hosted ? '如需确认最近的备份时间，请联系平台支持。' : '请向服务器管理员确认备份计划。';
    } else if (!hosted && issue === 'missing') {
      status = '正在等待自动备份';
      advice = owner ? '可以立即备份，也可以等应用自动完成。' : '请保持应用运行，系统将自动备份。';
      result = '待备份';
    } else if (!hosted && issue === 'unchecked') {
      status = '当前备份待验证';
      advice = '系统会自动检查这份备份。';
      result = '待验证';
    } else {
      attention = true;
      [status, advice] = faults[issue] ?? faults.report;
      if (issue === 'verify') result = '待重新检查';
      if (issue === 'stale') result = '记录已过期';
      if (hosted) {
        status = issue === 'report' ? '暂时无法获取平台备份状态' : '平台备份需要复核';
        advice = '请先刷新状态。如仍未恢复，请联系平台支持并提供最近备份时间。';
      } else if (!owner || (issue === 'verify' && !report?.canRetry)) {
        advice = '请通知账本所有者检查备份，然后刷新状态。';
      } else if (issue === 'verify') {
        advice += '如果仍有提示，请检查' + device + '剩余空间，或联系维护人员。';
      } else if (issue === 'drive' || issue === 'copy') {
        status = '副本暂未保存';
        advice = (report?.snapshotAt ? device + '备份已保留。' : '') + '请接回原磁盘或恢复网络连接，再重试。';
      }
    }
  }
  const loss = verified
    ? '按最近通过验证的备份估算，可能丢失最近 ' + lossWindow(age) + '的更改。'
      + (hosted || report?.kind === 'offsite' ? '' : '如果' + device + '和备份同时损坏，损失范围未知。')
    : '目前无法确认可恢复的数据范围，可能损失的时长未知。';
  return { scope, loss, status, advice, place, result, verified, attention, alert: attention ? status : '' };
}
