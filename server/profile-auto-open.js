// Opens the Work and Work (Shared) Claude Desktop profiles when the main (Personal) Claude Desktop starts.
// Acts only on the moment Personal goes from closed to open, so closing a profile by hand is not undone.
// The first reading after the dashboard starts only records the state: restarting the dashboard never reopens windows.

export const AUTO_OPEN_PROFILES = { work: 'Work', third: 'Third' }; // profile id -> launch-profile.ps1 -Name

export function createProfileAutoOpen({ launch, targets = AUTO_OPEN_PROFILES }) {
  let personalOpen = null;
  return function observe(running) {
    const open = Boolean(running && running.personal);
    const opened = [];
    if (personalOpen === false && open) {
      for (const [id, name] of Object.entries(targets)) {
        if (running[id]) continue;
        launch(name);
        opened.push(name);
      }
    }
    personalOpen = open;
    return opened;
  };
}
