import { spawnSync } from 'node:child_process';

function canRun(command, args = ['--version']) {
  const result = spawnSync(command, args, {
    stdio: 'ignore',
  });
  return !result.error && result.status === 0;
}

export function resolvePackageManager() {
  const npmExecPath = process.env.npm_execpath ?? '';
  if (npmExecPath) {
    return { command: process.execPath, prefix: [npmExecPath] };
  }

  if (process.platform === 'win32') {
    const cmd = process.env.ComSpec || 'cmd.exe';
    if (canRun(cmd, ['/d', '/s', '/c', 'corepack', 'pnpm', '--version'])) {
      return { command: cmd, prefix: ['/d', '/s', '/c', 'corepack', 'pnpm'] };
    }
    if (canRun(cmd, ['/d', '/s', '/c', 'pnpm', '--version'])) {
      return { command: cmd, prefix: ['/d', '/s', '/c', 'pnpm'] };
    }
  } else {
    if (canRun('corepack', ['pnpm', '--version'])) return { command: 'corepack', prefix: ['pnpm'] };
    if (canRun('pnpm')) return { command: 'pnpm', prefix: [] };
  }

  throw new Error('找不到 pnpm 或 Corepack。请先安装 Node.js 22.12+，然后运行 corepack enable pnpm。');
}

export function runPackageScript({ rootDir, label, script, args = [], stdio = 'inherit' }) {
  return runPackageCommand({ rootDir, label, args: ['run', script, ...args], stdio });
}

/**
 * Run pnpm through the same resolver on every supported platform. Keeping this
 * in one place matters because a fresh Windows checkout commonly has Corepack
 * but no globally exposed pnpm.cmd.
 */
export function runPackageCommand({ rootDir, label, args = [], stdio = 'inherit', allowFailure = false }) {
  const manager = resolvePackageManager();
  console.log(`\n== ${label} ==`);
  const result = spawnSync(manager.command, [...manager.prefix, ...args], {
    cwd: rootDir,
    stdio,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  if (!allowFailure && result.status !== 0) {
    const detail = String(result.stderr ?? result.stdout ?? '').trim();
    throw new Error(`${label} failed with exit code ${result.status ?? 1}${detail ? `: ${detail}` : ''}`);
  }
  return result;
}
