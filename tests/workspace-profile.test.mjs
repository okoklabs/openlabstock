import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBuildInfo } from '../src/server/build-info.mjs';
import { resolveWorkspaceProfile } from '../packages/contracts/src/workspace-profile.mjs';

const local = createBuildInfo({ capabilities: { warehouseTerminal: true } });
const hosted = createBuildInfo({ deploymentMode: 'hosted', authMode: 'fine', storageMode: 'postgres',
  capabilities: { warehouseTerminal: true, backupRestore: true } });

test('自托管按能力显示本机工具，托管不能误开本地备份和登记机', () => {
  assert.deepEqual(resolveWorkspaceProfile(local), { hosted: false, warehouseTerminal: true, backupRestore: true });
  assert.deepEqual(resolveWorkspaceProfile(hosted), { hosted: true, warehouseTerminal: false, backupRestore: false });
  assert.deepEqual(resolveWorkspaceProfile(createBuildInfo({ capabilities: { backupRestore: false } })),
    { hosted: false, warehouseTerminal: false, backupRestore: false });
});

test('配置不完整、版本不符或部署组合矛盾时拒绝选择登录模式', () => {
  for (const invalid of [undefined, null, {}, { ...local, format: undefined }, { ...local, format: 2 },
    { ...local, product: 'other' }, { ...local, deployment: { ...local.deployment, mode: 'other' } },
    { ...local, deployment: { ...local.deployment, auth: 'fine' } },
    { ...hosted, deployment: { ...hosted.deployment, storage: 'sqlite' } },
    { ...local, capabilities: { backupRestore: true } }, { ...hosted, capabilities: { warehouseTerminal: false } },
    { ...local, capabilities: { ...local.capabilities, backupRestore: 'false' } }]) {
    assert.throws(() => resolveWorkspaceProfile(invalid), /工作台配置/);
  }
});
