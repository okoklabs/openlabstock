import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandoff } from './handoff.mjs';

const rootDir = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function fail(message) {
  throw new Error(message);
}

function usage() {
  console.log(`OpenLabStock maintenance entry

Usage:
  corepack pnpm run maintenance -- handoff [--output openlabstock-handoff-YYYYMMDDTHHMMSSZ.tar.gz] [--no-untracked]
  corepack pnpm run maintenance -- database
  corepack pnpm run maintenance -- all [--output openlabstock-handoff-YYYYMMDDTHHMMSSZ.tar.gz] [--no-untracked]

handoff   Create a code handoff package outside the repository. It excludes runtime data.
database  Create a SQLite consistency backup using DATA_DIR and BACKUP_DIR.
all       Create both backups in one run; the code package and database snapshot stay separate.

The two backups are intentionally separate: a handoff package is for another maintainer or AI,
while a database backup contains laboratory accounts, inventory and transaction history.`);
}

export function parseHandoffArgs(args) {
  let output = null;
  let includeUntracked = true;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === '--output') {
      output = args[index + 1];
      if (!output) fail('--output requires a path');
      index += 1;
    } else if (argument === '--no-untracked') {
      includeUntracked = false;
    } else if (argument === '--help' || argument === '-h') {
      usage();
      return null;
    } else {
      fail(`Unknown handoff option: ${argument}`);
    }
  }
  return { output, includeUntracked };
}

function runDatabaseBackup() {
  const script = path.join(rootDir, 'scripts', 'backup.mjs');
  const result = spawnSync(process.execPath, [script], {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

function printHandoffResult(result) {
  console.log(`项目交接包已生成：${result.outputPath}`);
  console.log(`外层 SHA-256：${result.archiveHash}`);
  console.log(`校验文件：${result.checksumPath}`);
  console.log('未包含数据库、环境变量、日志或应用运行数据。');
  console.log('注意：完整 Git 历史可能包含提交者姓名、邮箱和历史内容，仅交给可信维护者或受控 AI。');
}

async function runHandoff(args) {
  const options = parseHandoffArgs(args);
  if (!options) return null;
  const result = await createHandoff(options);
  printHandoffResult(result);
  return result;
}

export async function runMaintenance(argv = process.argv.slice(2)) {
  const [command = 'help', ...args] = argv.filter((argument) => argument !== '--');
  if (command === 'help' || command === '--help' || command === '-h') {
    usage();
    return;
  }
  if (command === 'handoff') {
    return runHandoff(args);
  }
  if (command === 'all') {
    const handoff = await runHandoff(args);
    if (!handoff) return;
    console.log('\n开始生成独立的 SQLite 业务数据备份...');
    runDatabaseBackup();
    console.log('\n项目交接包与数据库备份已分别生成。不要把数据库备份交给只需要源码的接手者，也不要把它上传到公开仓库。');
    return handoff;
  }
  if (command === 'database') {
    runDatabaseBackup();
    return;
  }
  fail(`Unknown maintenance command: ${command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMaintenance().catch((error) => {
    console.error(`Maintenance failed: ${error.message}`);
    process.exitCode = 1;
  });
}
