// Opens the Work and Work (Shared) Claude Desktop profiles while the main (Personal) Claude Desktop is open.
// Each profile is opened at most once per Personal session, so a window closed by hand stays closed until Personal
// is quit and opened again. Works whatever the boot order: Personal opened before or after the dashboard.

export const AUTO_OPEN_PROFILES = { work: 'Work', third: 'Third' }; // profile id -> launch-profile.ps1 -Name

export function createProfileAutoOpen({ launch, targets = AUTO_OPEN_PROFILES }) {
  let openedThisSession = new Set();
  return function observe(running) {
    if (!running || !running.personal) {
      openedThisSession = new Set(); // Personal closed: the next Personal session gets its own opens
      return [];
    }
    const opened = [];
    for (const [id, name] of Object.entries(targets)) {
      if (running[id] || openedThisSession.has(id)) continue;
      openedThisSession.add(id); // marked before launching, so a failed launch is not retried every poll
      launch(name);
      opened.push(name);
    }
    return opened;
  };
}
