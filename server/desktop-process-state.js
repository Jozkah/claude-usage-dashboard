// CommandLineToArgvW-style tokenizer (backslash runs before a quote are halved).
export function splitWindowsCommandLine(command) {
  const args = [];
  let current = '';
  let inQuotes = false;
  let started = false;
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (char === '\\') {
      let count = 0;
      while (command[i] === '\\') { count++; i++; }
      if (command[i] === '"') {
        current += '\\'.repeat(Math.floor(count / 2));
        if (count % 2) current += '"'; else { inQuotes = !inQuotes; }
        started = true;
      } else { current += '\\'.repeat(count); i--; started = true; }
    } else if (char === '"') {
      if (inQuotes && command[i + 1] === '"') { current += '"'; i++; } else inQuotes = !inQuotes;
      started = true;
    } else if (/\s/.test(char) && !inQuotes) {
      if (started) { args.push(current); current = ''; started = false; }
    } else { current += char; started = true; }
  }
  if (started) args.push(current);
  return args;
}

export function userDataDirFromCommandLine(command) {
  const args = splitWindowsCommandLine(command || '');
  for (let i = 0; i < args.length; i++) {
    const match = args[i].match(/^--user-data-dir(?:=(.*))?$/i);
    if (!match) continue;
    const value = match[1] !== undefined ? match[1] : args[i + 1];
    if (value) return value;
  }
  return null;
}
