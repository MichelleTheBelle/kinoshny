// Ставит ежедневное задание Windows через schtasks и XML-описание.
// PowerShell на этой машине ограничен политикой AllSigned, поэтому обходимся
// средствами Node + schtasks.exe.
//
// Запуск: node install-task.js 10:00

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const taskName = 'KinoWatchlistSync';
const time = (process.argv[2] || '10:00').trim();

if (!/^\d{1,2}:\d{2}$/.test(time)) {
    console.error('Время должно быть в формате ЧЧ:ММ, например 10:00');
    process.exit(1);
}

const [hours, minutes] = time.split(':').map(Number);

if (hours > 23 || minutes > 59) {
    console.error('Некорректное время:', time);
    process.exit(1);
}

const now = new Date();
const start = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hours, minutes, 0);

// Если время уже прошло, первый запуск — завтра, иначе задание может
// сработать сразу после установки из-за StartWhenAvailable.
if (start <= now) {
    start.setDate(start.getDate() + 1);
}

const pad = value => String(value).padStart(2, '0');
const startBoundary = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}T${pad(hours)}:${pad(minutes)}:00`;

const syncDir = __dirname;
const updateJs = path.join(syncDir, 'daily.js');
const nodeExe = process.execPath;

function escapeXml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

const xml = `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Ежедневное обновление «Буду смотреть» и личных оценок с Кинопоиска</Description>
  </RegistrationInfo>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>${startBoundary}</StartBoundary>
      <Enabled>true</Enabled>
      <ScheduleByDay>
        <DaysInterval>1</DaysInterval>
      </ScheduleByDay>
    </CalendarTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>true</RunOnlyIfNetworkAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT2H</ExecutionTimeLimit>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${escapeXml(nodeExe)}</Command>
      <Arguments>&quot;${escapeXml(updateJs)}&quot; --headless</Arguments>
      <WorkingDirectory>${escapeXml(syncDir)}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;

const xmlPath = path.join(os.tmpdir(), `kino-watchlist-task-${Date.now()}.xml`);
fs.writeFileSync(xmlPath, Buffer.from('\ufeff' + xml, 'utf16le'));

const create = spawnSync('schtasks', ['/Create', '/TN', taskName, '/XML', xmlPath, '/F'], {
    encoding: 'utf8'
});

try {
    fs.rmSync(xmlPath, { force: true });
} catch {
    // временный файл мог остаться — не критично
}

if (create.status !== 0) {
    console.error('Не удалось создать задание:');
    console.error(create.stdout || '');
    console.error(create.stderr || '');
    process.exit(create.status || 1);
}

console.log(`Задание «${taskName}» создано: каждый день в ${pad(hours)}:${pad(minutes)}.`);
console.log(`Команда: "${nodeExe}" "${updateJs}" --headless`);

const query = spawnSync('schtasks', ['/Query', '/TN', taskName, '/FO', 'LIST'], {
    encoding: 'utf8'
});

if (query.status === 0) {
    console.log('\nПроверка:');
    console.log(query.stdout.trim());
}
