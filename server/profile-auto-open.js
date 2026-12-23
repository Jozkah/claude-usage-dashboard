// Opens the Work and Work (Shared) Claude Desktop profiles while the main (Personal) Claude Desktop is open.
// Each profile is opened at most once per Personal session, so a window closed by hand stays closed until Personal
// is quit and opened again, also when the dashboard restarts in between. Works whatever the boot order.

export const AUTO_OPEN_PROFILES = { work: 'Work', third: 'Third' }; // profile id -> launch-profile.ps1 -Name

/**
 * @param {{ launch: (name: string) => void, targets?: Record<string, string>, load?: () => { session: number, opened: string[] } | null,
 *   save?: (state: { session: number, opened: string[] }) => void }} options `load` and `save` keep the state between runs
 */
export function createProfileAutoOpen({ launch, targets = AUTO_OPEN_PROFILES, load = () => null, save = () => {} }) {
  let state = load() || { session: 0, opened: [] };
  /** @param {Record<string, number | null> | undefined} startedAt profile id -> when its window was started, null while closed; only the profiles this computer has */
  return function observe(startedAt) {
    const session = startedAt?.personal;
    if (!session) return [];
    if (state.session !== session) state = { session, opened: [] }; // Personal was started anew
    const opened = [];
    for (const [id, name] of Object.entries(targets)) {
      if (startedAt[id] !== null || state.opened.includes(id)) continue;
      state = { session, opened: [...state.opened, id] }; // before launching, so a failed launch is not retried every poll
      save(state);
      launch(name);
      opened.push(name);
    }
    return opened;
  };
}
