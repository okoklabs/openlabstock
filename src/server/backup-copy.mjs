import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { backupDigest as digest } from './instance-health.mjs';
import { copyFile, mkdir, readFile, rename, unlink, writeFile, realpath, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

export async function selectBackupFolder(network = false) {
  if (process.platform !== 'win32') throw new Error('Windows required');
  const script = `
    $ErrorActionPreference = 'Stop'
    Add-Type -AssemblyName System.Windows.Forms
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = '${network ? '选择由管理员映射的异地网络驱动器上的目录。' : '选择受控文件夹。'}副本含账号与库存。'
    try {
      if ($dialog.ShowDialog() -eq 'OK') {
        if (${network ? '$true' : '$false'}) {
          $root = [IO.Path]::GetPathRoot($dialog.SelectedPath)
          if ($root -notmatch '^[A-Za-z]:' -or [IO.DriveInfo]::new($root).DriveType -ne 'Network') { throw 'Mapped network drive required' }
        }
        [Console]::Write($dialog.SelectedPath)
      }
    } finally { $dialog.Dispose() }
  `;
  const program = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const { stdout } = await promisify(execFile)(program, ['-NoProfile', '-STA', '-Command', script],
    { windowsHide: true, timeout: 120000, encoding: 'utf8' });
  return stdout;
}

export function createBackupCopy({ backupDir, isActiveOwner }) {
  const config = path.join(backupDir, 'copy-target.json');
  const read = async () => {
    try { return JSON.parse(await readFile(config, 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  async function save(value) {
    const temp = config + '.' + randomUUID();
    await writeFile(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temp, config);
  }
  let failure = '';
  let copying = false;
  async function configure(folder, owner, { offsite = false } = {}) {
    if (!folder) {
      await unlink(config).catch(error => { if (error.code !== 'ENOENT') throw error; });
    } else {
      const base = await realpath(folder);
      if (!path.isAbsolute(base) || (!offsite && base.startsWith('\\\\'))) throw new Error('Local drive required');
      const id = randomUUID();
      const directory = path.join(base, 'OpenLabStock-' + id.slice(0, 8));
      await mkdir(directory, { mode: 0o700 });
      await writeFile(path.join(directory, '.ledger'), id, { flag: 'wx' });
      await mkdir(backupDir, { recursive: true });
      await save({ directory, id, owner, offsite });
    }
    failure = '';
  }

  async function status() {
    try {
      const target = await read();
      if (target && (!target.id || !path.isAbsolute(target.directory) || !target.owner)) throw new Error();
      return target ? { directory: target.directory, latest: target.latest ?? null,
        offsite: target.offsite === true, copying, failure } : null;
    } catch { return { failure: 'settings', copying: false }; }
  }

  let verifiedFile;
  async function sync(snapshot, verify = false) {
    copying = true;
    try {
      const target = await read();
      if (!target || snapshot.status !== 'ok') return;
      if (!isActiveOwner(target.owner)) { failure = 'owner'; return; }
      const { directory, id } = target;
      if (await readFile(path.join(directory, '.ledger'), 'utf8') !== id) {
        failure = 'drive';
        return;
      }
      const stamp = snapshot.createdAt.replace(/[-:.]/g, '');
      const name = snapshot.filename;
      const source = path.join(backupDir, 'automatic', name);
      const final = path.join(directory, stamp);
      const dest = path.join(final, name);
      let exists = false;
      try {
        const manifest = JSON.parse(await readFile(dest + '.json', 'utf8'));
        const info = await stat(dest);
        const key = [dest, info.size, info.mtimeMs, snapshot.sha256].join('|');
        exists = manifest.format === 1 && manifest.database === name && manifest.sha256 === snapshot.sha256
          && manifest.createdAt === snapshot.createdAt && manifest.bytes === snapshot.bytes && info.size === snapshot.bytes
          && ((!verify && key === verifiedFile) || await digest(dest) === snapshot.sha256);
        verifiedFile = exists ? key : undefined;
        if (!exists) { failure = 'integrity'; return; }
      } catch (error) {
        if (error instanceof SyntaxError) { failure = 'integrity'; return; }
        if (error.code !== 'ENOENT') throw error;
      }
      if (!exists) {
        const stage = path.join(directory, '.partial-' + randomUUID());
        await mkdir(stage, { mode: 0o700 });
        const file = path.join(stage, name);
        try {
          await copyFile(source, file);
          if (await digest(file) !== snapshot.sha256) { failure = 'integrity'; return; }
          await copyFile(source + '.json', file + '.json');
          await rename(stage, final);
        } finally {
          await unlink(file).catch(() => {});
          await unlink(file + '.json').catch(() => {});
          await rmdir(stage).catch(() => {});
        }
      }
      if (target.latest !== snapshot.createdAt) await save({ ...target, latest: snapshot.createdAt });
      failure = '';
      return dest;
    } catch (error) {
      failure = error.code === 'ENOSPC' ? 'full' : 'drive';
    } finally { copying = false; }
  }
  return { configure, status, sync };
}
