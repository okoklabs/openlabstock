// Shared by the browser and release checks: never infer a profile from the host.
export function resolveWorkspaceProfile(build) {
  const { deployment, capabilities } = build ?? {};
  const hosted = deployment?.mode === 'hosted' && deployment.auth === 'fine' && deployment.storage === 'postgres';
  const local = deployment?.mode === 'self-hosted' && deployment.auth === 'local' && deployment.storage === 'sqlite';
  if (build?.format !== 1 || build.product !== 'openlabstock' || !(hosted || local)
      || typeof capabilities?.warehouseTerminal !== 'boolean' || typeof capabilities.backupRestore !== 'boolean') {
    throw new Error('工作台配置缺失或版本不匹配，请联系管理员检查服务版本。');
  }
  return {
    hosted,
    warehouseTerminal: local && capabilities.warehouseTerminal,
    backupRestore: local && capabilities.backupRestore,
  };
}
