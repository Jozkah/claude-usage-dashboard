// The PowerShell scripts, run with pretend versions of the commands that would start programs or change Windows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const skip = process.platform !== 'win32';
const scripts = fileURLToPath(new URL('../scripts/', import.meta.url));

function powershell(command, env = {}) {
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command],
      { env: { ...process.env, ...env }, encoding: 'utf8' }, (error, stdout, stderr) => error ? reject(new Error(stderr || error.message)) : resolve(stdout.trim().split(/\r?\n/)));
  });
}

const PRETEND = `
  function Get-AppxPackage { [pscustomobject]@{ Version = '2.0'; InstallLocation = "$env:LOCALAPPDATA\\package"; PackageFamilyName = 'Claude_test' } }
  function Get-Command { }
  function Start-Sleep { }
  function Start-Process { param($FilePath, $ArgumentList, $WorkingDirectory, $WindowStyle, [switch]$PassThru)
    if ($FilePath -like '*Claude.exe') { [Console]::WriteLine("$FilePath $ArgumentList CONFIG=$env:CLAUDE_CONFIG_DIR$(if ($env:CLAUDE_CODE_SESSION_ID -or $env:ANTHROPIC_BASE_URL) { ' OF ANOTHER SESSION' })") }
    if ($PassThru) { [pscustomobject]@{ HasExited = $false } | Add-Member -PassThru ScriptMethod Refresh { } } }
`;

/** A temporary user folder with version 2.0 of a pretend Claude installed. */
async function withLauncher(use) {
  const local = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-'));
  const put = (file, content = 'x') => { fs.mkdirSync(path.dirname(path.join(local, file)), { recursive: true }); fs.writeFileSync(path.join(local, file), content); };
  put('package/app/Claude.exe');
  put('package/app/resources/app.asar');
  fs.cpSync(scripts, path.join(local, 'dashboard', 'scripts'), { recursive: true }); // it logs next to its own folder
  const launch = async (name, env) => (await powershell(`${PRETEND} & '${path.join(local, 'dashboard', 'scripts', 'launch-profile.ps1')}' -Name ${name}`, { LOCALAPPDATA: local, USERPROFILE: local, ...env }))
    .filter(Boolean).map((line) => line.replaceAll(local, '~'));
  try { await use({ local, put, launch, has: (file) => fs.existsSync(path.join(local, file)) }); }
  finally { fs.rmSync(local, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}

test('the launcher prepares a new Claude version, but never deletes one that still runs', { skip }, () => withLauncher(async ({ local, put, launch, has }) => {
  put('ClaudePortableWork2/0.9/resources/app.asar');
  put('ClaudePortableWork2/1.0/resources/app.asar');
  const program = path.join(local, 'ClaudePortableWork2', '1.0', 'Claude.exe');
  fs.copyFileSync(process.execPath, program);
  const running = spawn(program, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  await new Promise((resolve) => { running.once('spawn', resolve); });
  try {
    assert.deepEqual(await launch('Work2'), ['~\\ClaudePortableWork2\\2.0\\Claude.exe --user-data-dir="~\\ClaudeProfiles\\Work2" CONFIG=~\\.claude-work2']);
    assert.deepEqual(['0.9', '1.0', '2.0'].map((version) => has(`ClaudePortableWork2/${version}/resources/app.asar`)), [false, true, true]);
  } finally { running.kill(); await new Promise((resolve) => { running.once('exit', resolve); }); }
  await launch('Work2');
  assert.equal(has('ClaudePortableWork2/1.0'), false);
}));

test('for a window that is already open the launcher only brings it to the front', { skip }, () => withLauncher(async ({ local, put, launch, has }) => {
  put('ClaudePortableWork2/1.0/Claude.exe');
  put('ClaudePortableWork2/1.0/.complete');
  put('ClaudeProfiles/Work2/lockfile');
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', `$f = [IO.File]::Open('${path.join(local, 'ClaudeProfiles', 'Work2', 'lockfile')}', 'Open', 'ReadWrite', 'None'); 'held'; Start-Sleep 60`]);
  await new Promise((resolve) => { holder.stdout.once('data', resolve); });
  try {
    const [line, ...more] = await launch('Work2');
    assert.match(line, /^~\\ClaudePortableWork2\\1\.0\\Claude\.exe --user-data-dir="~\\ClaudeProfiles\\Work2"/);
    assert.deepEqual(more, []);
    assert.deepEqual([has('ClaudePortableWork2/1.0/Claude.exe'), has('ClaudePortableWork2/2.0')], [true, false]);
  } finally { holder.kill(); await new Promise((resolve) => { holder.once('exit', resolve); }); }
}));

test('Work uses the Claude Code folder of the main account, whoever started the launcher', { skip }, () => withLauncher(async ({ launch }) => {
  assert.deepEqual(await launch('Work', { CLAUDE_CONFIG_DIR: 'C:\\somewhere\\else' }), ['~\\ClaudePortableWork\\2.0\\Claude.exe --user-data-dir="~\\ClaudeProfiles\\Work" CONFIG=']);
}));

test('a window opened from inside a Claude session gets nothing of that session', { skip }, () => withLauncher(async ({ launch }) => {
  const session = { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'x', ANTHROPIC_BASE_URL: 'x', CLAUDE_CONFIG_DIR: 'x' };
  assert.deepEqual(await launch('Work2', session), ['~\\ClaudePortableWork2\\2.0\\Claude.exe --user-data-dir="~\\ClaudeProfiles\\Work2" CONFIG=~\\.claude-work2']);
}));

test('autostart entries that point to a folder that is gone are corrected, others are left alone', { skip }, async () => {
  const entry = (file) => `powershell.exe -WindowStyle Hidden -File "${file}"`;
  const here = path.join(scripts, 'start-dashboard.ps1');
  const run = (runEntry, taskArguments) => powershell(`
    $ast = [System.Management.Automation.Language.Parser]::ParseFile('${path.join(scripts, 'watch-dashboard.ps1')}', [ref]$null, [ref]$null)
    $function = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Repair-Autostart' }, $true)
    function Get-ItemProperty { [pscustomobject]@{ ClaudeUsageDashboard = $env:RUN_ENTRY } }
    function Set-ItemProperty { param($Path, $Name, $Value) [Console]::WriteLine("run $Value") }
    function Get-ScheduledTask { [pscustomobject]@{ TaskName = 'other'; Actions = @([pscustomobject]@{ Arguments = $null }) }
      [pscustomobject]@{ TaskName = 'mine'; Actions = @([pscustomobject]@{ Arguments = $env:TASK_ARGUMENTS }) } }
    function Set-ScheduledTask { process { [Console]::WriteLine("task $($_.TaskName) $($_.Actions[0].Arguments)") } }
    function Write-WatchLog { }
    . ([scriptblock]::Create($function.Extent.Text.Replace('$PSScriptRoot', "'${scripts.replace(/\\$/, '')}'")))
    Repair-Autostart`, { RUN_ENTRY: runEntry, TASK_ARGUMENTS: taskArguments });
  assert.deepEqual(await run(entry('C:\\gone\\scripts\\start-dashboard.ps1'), entry('C:\\gone\\scripts\\start-dashboard.ps1')), [`run ${entry(here)}`, `task mine ${entry(here)}`]);
  assert.deepEqual(await run(entry(here), entry(here)), ['']);
  assert.deepEqual(await run('', '-File "C:\\gone\\something-else.ps1"'), ['']);
});
