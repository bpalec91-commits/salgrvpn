import { createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, rm } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const version = process.env.SING_BOX_VERSION || '1.13.14';
const targets = process.argv.slice(2).length ? process.argv.slice(2) : [`${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch === 'x64' ? 'amd64' : process.arch}`];

function run(command, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit' });
    child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}`)));
  });
}

for (const target of targets) {
  if (!['linux-amd64', 'linux-arm64', 'windows-amd64', 'windows-arm64'].includes(target)) throw new Error(`Неподдерживаемая цель: ${target}`);
  const [platform, arch] = target.split('-'); const extension = platform === 'windows' ? 'zip' : 'tar.gz';
  const base = `sing-box-${version}-${platform}-${arch}`;
  const url = `https://github.com/SagerNet/sing-box/releases/download/v${version}/${base}.${extension}`;
  const temporary = join(tmpdir(), `salgrvpn-${base}`); const archive = `${temporary}.${extension}`;
  await rm(temporary, { recursive: true, force: true }); await rm(archive, { force: true });
  console.log(`Downloading ${url}`);
  const response = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'SalgrVPN build' } });
  if (!response.ok) throw new Error(`Download failed: HTTP ${response.status}`);
  await pipeline(response.body, createWriteStream(archive)); await mkdir(temporary, { recursive: true });
  if (extension === 'zip') await run('unzip', ['-q', archive, '-d', temporary]); else await run('tar', ['-xzf', archive, '-C', temporary]);
  const executable = platform === 'windows' ? 'sing-box.exe' : 'sing-box';
  const destination = join('resources', 'sing-box', target, executable); await mkdir(join('resources', 'sing-box', target), { recursive: true });
  await copyFile(join(temporary, base, executable), destination); if (platform !== 'windows') await chmod(destination, 0o755);
  await rm(temporary, { recursive: true, force: true }); await rm(archive, { force: true });
  console.log(`Bundled ${destination}`);
}