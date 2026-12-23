import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Copy, Hourglass, LayoutGrid, List, Link2, LogIn, MessagesSquare, Monitor, Plus, RefreshCw, RotateCw, Terminal, Trash2, Users, WifiOff, X } from 'lucide-react';
import { openClaude, removeAccount, restartDesktop, setTeamSeat, shareLocalChats, syncAllAccounts, startAccountLogin, syncCodeSetup, syncDesktopChats, useNow, useUsage } from './lib/api';
import { useTheme } from './lib/theme';
import { useAlerts, useNotifyPref } from './lib/alerts';
import { useEffectsPref } from './lib/effects';
import type { Account, RangeKey } from './lib/types';
import { bestAccount } from './lib/format';
import { Header } from './components/Header';
import { TrendCard } from './components/TrendCard';
import { ResetTimeline } from './components/ResetTimeline';
import { AccountRow } from './components/AccountRow';
import { AccountTile } from './components/AccountTile';
import { PooledLimits } from './components/PooledLimits';
import { LazySection } from './components/LazySection';
import { useScrollRestore } from './lib/scroll';
import { AccountMenu, type MenuAction } from './components/AccountMenu';
import { ErrorBoundary } from './components/ErrorBoundary';
import { LimitTable } from './components/LimitTable';
import { DailyUsage } from './components/DailyUsage';
import { Ago } from './components/Countdown';
import { SyncSetupDialog } from './components/SyncSetupDialog';
import { AddAccountDialog } from './components/AddAccountDialog';
import { Modal } from './components/Modal';
import { PRODUCT, providerOf } from './components/ProviderIcon';

export default function App() {
  const notify = useNotifyPref();
  const { data, loading, error, stalled, lastLoad, refresh, restart } = useUsage(notify.enabled);
  // coarse clock for sorting and reset detection; per-second countdown text lives in <Countdown> leaves
  const now = useNow(30_000);
  const { dark, toggle } = useTheme();
  const effects = useEffectsPref();

  const [selected, setSelected] = useState('all');
  const [view, setViewState] = useState<'list' | 'grid'>(() => { try { return localStorage.getItem('cud-accounts-view') === 'grid' ? 'grid' : 'list'; } catch { return 'list'; } });
  const setView = (v: 'list' | 'grid') => { setViewState(v); try { localStorage.setItem('cud-accounts-view', v); } catch { /* private mode */ } };
  const [range, setRange] = useState<RangeKey>('24h');
  const [addOpen, setAddOpen] = useState(false);
  const [toRemove, setToRemove] = useState<Account | null>(null);
  const [removeError, setRemoveError] = useState('');
  const [removing, setRemoving] = useState(false);
  const [toRestart, setToRestart] = useState<Account | null>(null);
  const [restarting, setRestarting] = useState<string | null>(null);
  const [contextAccount, setContextAccount] = useState<{ account: Account; x: number; y: number } | null>(null);
  const [setup, setSetup] = useState<{ open: boolean; sourceId: string; targetId: string }>({ open: false, sourceId: '', targetId: '' });
  const [notice, setNotice] = useState<{ text: string; failed: boolean } | null>(null);

  useScrollRestore(!!data);
  const accounts = useMemo(() => data?.accounts ?? [], [data]);
  const claude = useMemo(() => accounts.filter((a) => !a.provider), [accounts]);
  const visible = selected === 'all' ? accounts : accounts.filter((a) => a.id === selected);
  // history only changes when a new reading is recorded, not on every poll
  const tick = useMemo(() => accounts.reduce((m, a) => Math.max(m, a.fetchedAt || 0), 0), [accounts]);

  useAlerts(accounts, notify.enabled);

  // pause animations while the tab is hidden
  useEffect(() => {
    const sync = () => document.documentElement.classList.toggle('page-hidden', document.hidden);
    document.addEventListener('visibilitychange', sync);
    return () => document.removeEventListener('visibilitychange', sync);
  }, []);

  // status banner: auto-dismiss after a while, except for failures
  useEffect(() => {
    if (!notice || notice.failed) return;
    const id = setTimeout(() => setNotice(null), 12_000);
    return () => clearTimeout(id);
  }, [notice]);

  const openMenuAt = useCallback((account: Account, x: number, y: number) => setContextAccount({ account, x, y }), []);

  const openAccountMenu = (account: Account, e: MouseEvent) => {
    e.preventDefault();
    openMenuAt(account, e.clientX, e.clientY);
  };

  const openMenuFromButton = (account: Account, anchor: HTMLElement) => {
    const r = anchor.getBoundingClientRect();
    openMenuAt(account, r.right - 256, r.bottom + 4);
  };

  const runAction = async (fn: () => Promise<string>, fallback: string) => {
    setContextAccount(null);
    try { setNotice({ text: await fn(), failed: false }); }
    catch (err) { setNotice({ text: err instanceof Error ? err.message : fallback, failed: true }); }
  };

  const menuActions = (target: Account): MenuAction[] => {
    const account: MenuAction[] = [];
    const needsLogin = ['no_login', 'expired'].includes(target.authStatus ?? target.status);
    if (target.provider !== 'cursor') {
      account.push({
        group: 'Account', icon: <LogIn />, label: needsLogin ? 'Sign in for usage' : 'Sign in again',
        hint: target.provider ? 'Opens the service\u2019s own sign-in in a terminal window.' : 'Opens Claude Code\u2019s sign-in. Usage refreshes by itself afterwards.',
        run: () => void runAction(() => signInForUsage(target), 'Could not start sign-in.'),
      });
    }
    account.push({ group: 'Account', icon: <Trash2 />, label: 'Remove from dashboard', hint: 'Its login and files are not touched.', danger: true, run: () => { setContextAccount(null); setToRemove(target); } });

    if (target.provider) {
      const product = PRODUCT[target.provider];
      const open: MenuAction[] = target.provider === 'cursor' ? [] : [{ group: 'Open', icon: <Terminal />, label: `Open ${product} as ${target.name}`, run: () => void runAction(() => openClaude(target.id, 'code', target.name, product), `Could not open ${product}.`) }];
      return [...open, ...account];
    }

    const out: MenuAction[] = [
      { group: 'Open', icon: <Terminal />, label: 'Open Claude Code', hint: `In a new terminal as ${target.name}.`, run: () => void runAction(() => openClaude(target.id, 'code', target.name), 'Could not open Claude Code.') },
      { group: 'Open', icon: <Monitor />, label: 'Open Claude Desktop', hint: 'Its Desktop login is separate: log out in Desktop once, then sign in to this account.', run: () => void runAction(() => openClaude(target.id, 'desktop', target.name), 'Could not open Claude Desktop.') },
    ];
    if (target.desktop?.canRestart) {
      out.push({ group: 'Open', icon: <RotateCw />, label: 'Restart Claude Desktop', hint: 'Shows what changed in the other accounts.', run: () => { setContextAccount(null); setToRestart(target); } });
    }
    // source for chat sharing: the 'personal' account when present, otherwise any other account
    const source = claude.find((a) => a.id === 'personal' && a.id !== target.id) ?? claude.find((a) => a.id !== target.id);
    if (source) {
      out.push(
        { group: 'Sync', icon: <RefreshCw />, label: 'Sync all accounts', hint: 'Chats, skills, commands, agents and plugins.', run: () => void runAction(syncAllAccounts, 'Could not sync the accounts.') },
        { group: 'Sync', icon: <Link2 />, label: `Share ${source.name} chats here`, hint: 'Links its Claude Code chat history into this account.', run: () => void runAction(() => shareLocalChats(source.id, target.id, target.name), 'Could not share local chats.') },
        { group: 'Sync', icon: <MessagesSquare />, label: 'Sync Claude Desktop now', hint: 'Chats, names and groups. Also happens by itself.', run: () => void runAction(syncDesktopChats, 'Could not sync Claude Desktop.') },
        { group: 'Sync', icon: <Copy />, label: 'Copy plugins and skills…', hint: 'Pick what to copy from another account.', run: () => { setContextAccount(null); setSetup({ open: true, sourceId: source.id, targetId: target.id }); } },
      );
    }
    if (/^Team\b/i.test(target.plan ?? '')) {
      const seat = (tier: 'standard' | 'premium' | null, label: string) => ({
        group: 'Team seat', icon: <Users />, label, checked: target.seatTier === (tier ?? undefined) && tier !== null,
        run: () => void runAction(async () => { const message = await setTeamSeat(target.id, tier); await refresh(true); return message; }, 'Could not save Team seat.'),
      });
      out.push(seat('standard', 'Standard seat'), seat('premium', 'Premium seat'));
      if (target.seatTier) out.push({ ...seat(null, 'Clear seat label'), icon: <X /> });
    }
    return [...out, ...account];
  };

  const signInForUsage = async (account: Account) => {
    await startAccountLogin(account.id);
    return `${PRODUCT[providerOf(account)]} sign-in opened for ${account.name}. Finish it there; usage then refreshes by itself.`;
  };
  const signInFromCard = async (account: Account) => setNotice({ text: await signInForUsage(account), failed: false });

  // fall back to the overview if the selected account disappears
  useEffect(() => {
    if (selected !== 'all' && data && !accounts.some((a) => a.id === selected)) setSelected('all');
  }, [data, accounts, selected]);

  // refresh a few seconds after a window resets
  const resetSeen = useRef(new Set<string>());
  const resetTimers = useRef(new Set<ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const present = new Set<string>();
    for (const a of accounts) {
      for (const w of a.windows ?? []) {
        if (!w.resetsAt) continue;
        const id = a.id + '|' + w.resetsAt;
        present.add(id);
        const at = new Date(w.resetsAt).getTime();
        if (!a.stale && at > Date.now() - 60000 && at - Date.now() < 8 * 864e5 && !resetSeen.current.has(id)) {
          resetSeen.current.add(id);
          const timer = setTimeout(() => { resetTimers.current.delete(timer); void refresh(true); }, Math.max(0, at - Date.now() + 4000));
          resetTimers.current.add(timer);
        }
      }
    }
    for (const id of resetSeen.current) if (!present.has(id)) resetSeen.current.delete(id); // prune
  }, [now, accounts, refresh]);
  useEffect(() => {
    const timers = resetTimers.current;
    return () => { timers.forEach(clearTimeout); timers.clear(); };
  }, []);

  const select = useCallback((id: string) => { setSelected(id); setNotice(null); }, []);
  const closeAdd = useCallback(() => setAddOpen(false), []);
  const onAdded = useCallback(() => void refresh(true), [refresh]);
  const closeRemove = useCallback(() => { setToRemove(null); setRemoveError(''); }, []);
  const closeRestart = useCallback(() => setToRestart(null), []);
  const closeContext = useCallback(() => setContextAccount(null), []);
  const closeSetup = useCallback(() => setSetup((s) => ({ ...s, open: false })), []);
  const runSetup = useCallback((sourceId: string, targetId: string) => {
    const name = accounts.find((a) => a.id === targetId)?.name;
    setSetup((s) => ({ ...s, open: false }));
    void runAction(() => syncCodeSetup(sourceId, targetId, name), 'Could not sync local Claude Code setup.');
  }, [accounts]);

  const confirmRemove = async () => {
    if (!toRemove || removing) return;
    setRemoving(true);
    setRemoveError('');
    try {
      await removeAccount(toRemove.id);
      closeRemove();
      void refresh(true);
    } catch (err) {
      setRemoveError(err instanceof Error ? err.message : 'Could not remove the account.');
    } finally {
      setRemoving(false);
    }
  };

  const confirmRestart = async () => {
    if (!toRestart || restarting) return;
    const { id, name } = toRestart;
    setToRestart(null);
    setRestarting(id);
    await runAction(() => restartDesktop(id, name), 'Could not restart Claude Desktop.');
    setRestarting(null);
    void refresh(true);
  };

  const best = bestAccount(accounts);
  const headline = best ? `Most room: ${best.name}` : 'Usage limits';
  const services = new Intl.ListFormat('en-GB').format(new Set(accounts.map((a) => PRODUCT[providerOf(a)])));
  const hint = `${accounts.length ? `${accounts.length} account${accounts.length === 1 ? '' : 's'} of ${services}. ` : ''}The limits show what is left, the bars of an account what was used. The tick is even pacing.`;
  const pick = (id: string) => { select(id); document.getElementById('accounts')?.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' }); };

  return (
    <div className="relative min-h-full overflow-x-clip">
      <Header ready={!!data} dark={dark} loading={loading} onToggleTheme={toggle} onRefresh={() => void refresh(true)} notify={notify} effects={effects} />

      <main className="relative z-10 mx-auto w-full max-w-[1040px] px-4 pt-8 pb-24 sm:px-5">
        <header className="animate-rise">
          <h1 className="text-[32px] leading-tight font-semibold tracking-[-0.04em] text-balance">{headline}</h1>
          <p className="mt-1.5 max-w-[60ch] text-[14px] leading-relaxed text-muted-fg text-pretty">{hint}</p>
        </header>

        <div className="mt-7 flex flex-col gap-4">
          {error && (
            <div role="alert" className="animate-rise flex flex-wrap items-center gap-3 rounded-xl border border-bad/40 bg-bad/10 px-4 py-3 text-sm">
              <WifiOff className="size-4 shrink-0 text-bad" />
              <span className="min-w-0 flex-1">
                The dashboard server isn’t reachable ({error}).
                {data && lastLoad ? <> Showing the last reading from <Ago since={lastLoad} />.</> : null}
              </span>
              <button onClick={() => void refresh(true)} className="rounded-lg border border-line bg-card px-3 py-1.5 text-xs font-semibold transition-transform active:scale-[0.96]">Retry</button>
            </div>
          )}

          {stalled && !error && (
            <div role="status" className="animate-rise flex flex-wrap items-center gap-3 rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-sm">
              <Hourglass className="size-4 shrink-0 text-warn" />
              <span className="min-w-0 flex-1">
                The dashboard server is slow to answer.{data && lastLoad ? <> Showing the last reading from <Ago since={lastLoad} />.</> : ' Still waiting for the first reading.'}
              </span>
              <button onClick={restart} className="rounded-lg border border-line bg-card px-3 py-1.5 text-xs font-semibold transition-transform active:scale-[0.96]">Cancel and retry</button>
            </div>
          )}

          {!data && !error && (
            <div className="panel overflow-hidden">
              {[0, 1, 2].map((i) => <div key={i} className="h-[118px] animate-pulse border-t border-line bg-frame/50 first:border-t-0" />)}
            </div>
          )}

          {data && (
            <>
              <section id="limits" className="scroll-mt-16">
                <h2 className="mb-3 px-1 text-[18px] font-semibold tracking-[-0.02em] text-balance">Limits</h2>
                <PooledLimits accounts={accounts} now={now} onPick={pick} />
              </section>

              <section id="accounts" className="mt-8 scroll-mt-16">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-3 px-1">
                  <h2 className="text-[18px] font-semibold tracking-[-0.02em] text-balance">Accounts</h2>
                  <div className="flex w-full min-w-0 flex-wrap items-center gap-2 sm:w-auto">
                    {accounts.length > 1 && (
                      <div role="group" aria-label="Show accounts" className="flex max-w-full min-w-0 overflow-x-auto rounded-lg border border-line bg-frame p-0.5 text-[12.5px]">
                        {[{ id: 'all', name: 'All' }, ...accounts].map((a) => (
                          <button
                            key={a.id} onClick={() => select(a.id)} aria-pressed={selected === a.id}
                            className={`relative max-w-[120px] shrink-0 truncate rounded-md px-2.5 py-1 font-medium transition-[color,background-color] duration-150 after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] ${selected === a.id ? 'bg-card text-fg shadow-[0_1px_2px_rgba(0,0,0,0.12)]' : 'text-muted-fg hover:text-fg'}`}
                          >
                            {a.name}
                          </button>
                        ))}
                      </div>
                    )}
                    <div role="group" aria-label="Account layout" className="flex rounded-lg border border-line bg-frame p-0.5">
                      {([['list', List, 'List'], ['grid', LayoutGrid, 'Grid']] as const).map(([id, Icon, name]) => (
                        <button key={id} onClick={() => setView(id)} aria-pressed={view === id} aria-label={`${name} view`} title={`${name} view`}
                          className={`relative grid size-7 place-items-center rounded-md transition-[color,background-color] duration-150 after:absolute after:-inset-1 after:content-[''] ${view === id ? 'bg-card text-fg shadow-[0_1px_2px_rgba(0,0,0,0.12)]' : 'text-muted-fg hover:text-fg'}`}>
                          <Icon className="size-4" />
                        </button>
                      ))}
                    </div>
                    <button onClick={() => setAddOpen(true)} className="inline-flex items-center gap-1.5 rounded-lg border border-line bg-card px-3 py-1.5 text-[13px] font-semibold transition-[transform,border-color] duration-150 active:scale-[0.96] hover:border-fg/40">
                      <Plus className="size-3.5" /> Add account
                    </button>
                  </div>
                </div>
                {view === 'grid' && visible.length > 0 ? (
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(212px,1fr))] gap-3">
                    {visible.map((a) => (
                      <ErrorBoundary key={a.id} label={a.name}>
                        <AccountTile account={a} now={now} onContextMenu={(e) => openAccountMenu(a, e)} onOpen={(el) => openMenuFromButton(a, el)} />
                      </ErrorBoundary>
                    ))}
                  </div>
                ) : (
                  <div className="panel overflow-hidden">
                    {visible.map((a) => (
                      <ErrorBoundary key={a.id} label={a.name}>
                        <AccountRow
                          account={a} now={now} best={!!best && best.id === a.id && selected === 'all'} onRemove={setToRemove} onLogin={signInFromCard}
                          onRestart={setToRestart} restarting={restarting === a.id}
                          onContextMenu={(e) => openAccountMenu(a, e)} onMenu={(el) => openMenuFromButton(a, el)} onLongPress={(x, y) => openMenuAt(a, x, y)}
                        />
                      </ErrorBoundary>
                    ))}
                    {visible.length === 0 && <div className="p-10 text-center text-sm text-muted-fg">No accounts yet. Use “Add account” to start.</div>}
                  </div>
                )}
              </section>

              <section id="resets" className="mt-10 scroll-mt-16">
                <h2 className="mb-1 px-1 text-[18px] font-semibold tracking-[-0.02em] text-balance">Resets and trend</h2>
                <p className="mb-4 px-1 text-[13.5px] text-subtle-fg">When each window refills, how fast you are spending it, and the limits behind every account.</p>
                <LazySection minHeight={820}>
                <div className="flex flex-col gap-4">
                  <div className="grid gap-4 lg:grid-cols-5">
                    <div className="min-w-0 lg:col-span-3">
                      <ErrorBoundary label="Usage trend"><TrendCard accounts={accounts} preferredId={selected} tick={tick} range={range} onRange={setRange} /></ErrorBoundary>
                    </div>
                    <div className="min-w-0 lg:col-span-2">
                      <ErrorBoundary label="Upcoming resets"><ResetTimeline accounts={accounts} now={now} /></ErrorBoundary>
                    </div>
                  </div>
                  <ErrorBoundary label="Limit monitor"><LimitTable accounts={visible} now={now} /></ErrorBoundary>
                </div>
                </LazySection>
              </section>

              <section id="usage" className="mt-10 scroll-mt-16">
                <LazySection minHeight={1200}><ErrorBoundary label="Daily usage"><DailyUsage /></ErrorBoundary></LazySection>
              </section>
            </>
          )}
        </div>

        <p className="mt-14 text-center text-xs leading-relaxed text-subtle-fg">
          {data?.mock ? 'Sample data. ' : ''}Numbers come from each provider’s own account totals through unofficial endpoints, so they can change without notice.
          Logins are read locally and never leave your machine.
        </p>
      </main>

      <AddAccountDialog open={addOpen} onClose={closeAdd} onAdded={onAdded} />
      {contextAccount && (
        <AccountMenu
          account={contextAccount.account}
          x={contextAccount.x}
          y={contextAccount.y}
          actions={menuActions(contextAccount.account)}
          emptyHint="Add a second account to share chats or sync Desktop data between accounts."
          onClose={closeContext}
        />
      )}

      {/* in view wherever the page is scrolled to: actions start from cards far below the top */}
      <div aria-live={notice?.failed ? 'assertive' : 'polite'} className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center p-4">
        {notice && (
          <div className={`animate-rise pointer-events-auto flex w-full max-w-[600px] items-start gap-3 rounded-xl border bg-card px-4 py-3 text-sm shadow-2xl ${notice.failed ? 'border-bad/50' : 'border-line'}`}>
            <span className="min-w-0 flex-1 break-words">{notice.text}</span>
            <button onClick={() => setNotice(null)} aria-label="Dismiss message" className="rounded-md p-0.5 text-muted-fg transition-colors hover:bg-frame hover:text-fg"><X className="size-4" /></button>
          </div>
        )}
      </div>

      <SyncSetupDialog open={setup.open} accounts={claude} defaultSourceId={setup.sourceId} defaultTargetId={setup.targetId} onClose={closeSetup} onRun={runSetup} />

      <Modal open={!!toRestart} onClose={closeRestart} title={`Restart Claude Desktop for ${toRestart?.name ?? ''}?`}>
        <p className="text-sm text-muted-fg">
          The window closes and opens again with the chats, names and groups of all accounts. Terminals, previews and scheduled prompts in that window stop.
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={closeRestart} className="rounded-lg border border-line px-3.5 py-2 text-sm transition-colors hover:bg-frame">Cancel</button>
          <button onClick={() => void confirmRestart()} className="rounded-lg bg-primary px-3.5 py-2 text-sm font-medium text-primary-fg transition-opacity hover:opacity-90">Restart</button>
        </div>
      </Modal>

      <Modal open={!!toRemove} onClose={closeRemove} title="Remove account?">
        <p className="text-sm text-muted-fg">
          “{toRemove?.name}” and its recorded usage history are removed from this dashboard. Its login and files are not touched.
        </p>
        {removeError && <p role="alert" className="mt-3 text-[13px] text-bad">{removeError}</p>}
        <div className="mt-5 flex justify-end gap-2">
          <button onClick={closeRemove} className="rounded-lg border border-line px-3.5 py-2 text-sm transition-colors hover:bg-frame">Cancel</button>
          <button disabled={removing} onClick={() => void confirmRemove()} className="rounded-lg bg-bad px-3.5 py-2 text-sm font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-60">
            {removing ? 'Removing…' : 'Remove'}
          </button>
        </div>
      </Modal>
    </div>
  );
}
