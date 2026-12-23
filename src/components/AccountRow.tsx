import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { ChevronDown, EllipsisVertical, KeyRound, TriangleAlert, Trash2, UserX, WifiOff } from 'lucide-react';
import { ProviderIcon, providerOf } from './ProviderIcon';
import { planClasses } from '../lib/plan';
import type { Account, UsageWindow } from '../lib/types';
import { colorVar, fmtAgo, isIdle, levelFor, mainWindows, retryNote } from '../lib/format';
import { accountReset } from '../lib/reset';
import { useNow } from '../lib/api';
import { LONG_PRESS_MS, movedTooFar } from '../lib/keyboard';
import { Chip } from './Chip';
import { UsageBar } from './UsageBar';
import { Countdown } from './Countdown';

interface Props {
  account: Account;
  now: number;
  best?: boolean;
  onRemove: (a: Account) => void;
  onLogin: (a: Account) => Promise<void>;
  onRestart: (a: Account) => void;
  restarting?: boolean;
  onContextMenu?: (e: MouseEvent<HTMLElement>) => void;
  /** Opens the account action menu from a visible button (keyboard and touch friendly). */
  onMenu?: (anchor: HTMLElement) => void;
  /** Touch long-press on the row (iOS fires no contextmenu event). */
  onLongPress?: (x: number, y: number) => void;
}

const SHORT: Record<string, string> = { five_hour: '5 hour', seven_day: 'Weekly' };
const shortLabel = (w: UsageWindow) => SHORT[w.key] ?? w.label.replace(/ · all models$/i, '');

function ResetCountdown({ at, estimated }: { at: number; estimated: boolean }) {
  const now = useNow(1000);
  if (at <= now) return <>Reset reached, updating usage</>;
  return <>{estimated ? 'Estimated reset in ' : 'Resets in '}<b className="font-semibold text-fg tabular-nums"><Countdown at={at} /></b></>;
}

function Bar({ w, now, account }: { w: UsageWindow; now: number; account: Account }) {
  const reset = accountReset(account, w, now);
  return (
    <div>
      <div className="mb-1.5 flex items-center justify-between text-[13px]">
        <span>{w.label}</span>
        <span className="tabular-nums text-muted-fg">{w.expired ? 'previous period · ' : ''}{Math.round(w.used)}% used</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-frame">
        <div className="h-full rounded-full" style={{ width: `${w.used}%`, background: colorVar(levelFor(w.used)), transition: 'width 0.5s var(--ease-out-expo)' }} />
      </div>
      {(w.resetsAt || account.stale) && (
        <div className="mt-1 text-[11.5px] text-subtle-fg">
          {reset ? <ResetCountdown at={reset.at} estimated={reset.estimated} /> : account.stale ? 'Reset time unavailable' : 'Awaiting updated reset'}
        </div>
      )}
    </div>
  );
}

function Chats({ a }: { a: Account }) {
  const list = a.sessions ?? [];
  if (!list.length) return <p className="text-[13px] text-subtle-fg">No active chats</p>;
  const shown = list.slice(0, 6);
  return (
    <ul className="flex flex-col gap-1.5">
      {shown.map((s) => (
        <li key={s.id} className="flex min-w-0 items-center gap-2 text-[13px]">
          <span title={s.state === 'paused' ? '5-hour limit reached' : s.state === 'waiting' ? 'Waiting' : 'Working'} className={`block size-[7px] shrink-0 rounded-full ${s.state === 'paused' ? 'bg-bad' : s.state === 'waiting' ? 'bg-warn' : 'bg-good'}`} />
          <span className="min-w-0 flex-1 truncate">{s.name || s.folder || 'Untitled chat'}</span>
          <span className="ml-auto shrink-0 text-[11.5px] text-subtle-fg">{s.state === 'paused' ? 'limit paused' : s.state === 'waiting' ? 'waiting' : 'working'}</span>
        </li>
      ))}
      {list.length > shown.length && <li className="text-[11.5px] text-subtle-fg">+{list.length - shown.length} more</li>}
    </ul>
  );
}

/** Claude Desktop reads chats and groups only when it starts, so an open window falls behind. */
function RestartNote({ a, onRestart, restarting }: { a: Account; onRestart: (a: Account) => void; restarting: boolean }) {
  const { waiting = 0, working = 0, canRestart = false } = a.desktop ?? {};
  if (!restarting && !waiting) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 text-[12.5px] text-muted-fg">
      <span className="min-w-0 flex-1">
        {restarting ? 'Claude Desktop restarts once it has saved everything…'
          : `Its open Claude window does not show ${waiting} change${waiting === 1 ? '' : 's'} from other accounts yet.`}
      </span>
      {canRestart && !restarting && (
        <button
          disabled={working > 0} onClick={() => onRestart(a)}
          title={working ? `${working === 1 ? 'A chat is' : `${working} chats are`} still working in this window` : undefined}
          className="rounded-lg border border-line bg-card px-3 py-1.5 text-xs font-semibold transition-transform active:scale-[0.96] disabled:opacity-50"
        >
          {working ? 'Chat still working' : 'Restart window'}
        </button>
      )}
    </div>
  );
}

/** What a person has to do in the Claude Desktop of this account, if anything. */
function DesktopNotes({ a, onRestart, restarting }: { a: Account; onRestart: (a: Account) => void; restarting: boolean }) {
  if (!restarting && !a.desktop?.waiting && !a.desktop?.signIn) return null;
  return (
    <div className="grid gap-2">
      {a.desktop?.signIn && (
        <p role="status" className="text-[12.5px] text-muted-fg">
          <b className="font-semibold text-warn">Claude Desktop needs a new sign-in.</b> Log out and back in there, or chats may not start. Chats, names and groups are kept.
        </p>
      )}
      <RestartNote a={a} onRestart={onRestart} restarting={restarting} />
    </div>
  );
}

/** Chats are known for Claude Code and Codex only. */
const hasChats = (a: Account) => !a.provider || a.provider === 'codex';
const chatSummary = (a: Account) => {
  const list = a.sessions ?? [];
  const working = list.filter((s) => s.working).length;
  const paused = list.filter((s) => s.state === 'paused').length;
  if (!list.length) return 'No open chats';
  return `${list.length} open chat${list.length === 1 ? '' : 's'}${working ? ` · ${working} working` : ''}${paused ? ` · ${paused} limit paused` : ''}`;
};

/** A ruled row in the accounts ledger. Click it to see chats, extra limits and the folder. */
export function AccountRow({ account: a, now, best = false, onRemove, onLogin, onRestart, restarting = false, onContextMenu, onMenu, onLongPress }: Props) {
  const [open, setOpen] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const needsLogin = a.provider !== 'cursor' && ['no_login', 'expired'].includes(a.authStatus ?? a.status);

  const press = useRef<{ timer: ReturnType<typeof setTimeout>; x: number; y: number } | null>(null);
  const cancelPress = () => { if (press.current) { clearTimeout(press.current.timer); press.current = null; } };
  useEffect(() => cancelPress, []);
  const touch = onLongPress ? {
    onPointerDown: (e: PointerEvent<HTMLElement>) => {
      if (e.pointerType !== 'touch' || (e.target as HTMLElement).closest('button, a, input, select')) return;
      cancelPress();
      const x = e.clientX, y = e.clientY;
      press.current = { x, y, timer: setTimeout(() => { press.current = null; onLongPress(x, y); }, LONG_PRESS_MS) };
    },
    onPointerMove: (e: PointerEvent<HTMLElement>) => {
      if (press.current && movedTooFar(e.clientX - press.current.x, e.clientY - press.current.y)) cancelPress();
    },
    onPointerUp: cancelPress,
    onPointerCancel: cancelPress,
  } : {};

  const signIn = async () => {
    setSigningIn(true);
    setLoginError(null);
    try { await onLogin(a); } catch (error) { setLoginError(error instanceof Error ? error.message : 'Could not start sign-in.'); }
    finally { setSigningIn(false); }
  };
  const loginButton = needsLogin && (
    <div className="mt-3">
      <button disabled={signingIn} className="rounded-lg bg-primary px-3.5 py-2 text-xs font-semibold text-primary-fg transition-transform active:scale-[0.96] disabled:opacity-50" onClick={() => void signIn()}>{signingIn ? 'Opening sign-in…' : 'Sign in for usage'}</button>
      {loginError && <p role="alert" className="mt-2 text-xs text-bad">{loginError}</p>}
    </div>
  );

  const actions = (
    <div className="flex items-center gap-0.5">
      {onMenu && (
        <button
          onClick={(e) => { e.stopPropagation(); onMenu(e.currentTarget); }}
          aria-haspopup="menu" aria-label={`${a.name} actions`} title="Account actions"
          className="relative grid size-8 place-items-center rounded-lg text-subtle-fg transition-colors hover:bg-frame hover:text-fg"
        >
          <EllipsisVertical className="size-4" />
        </button>
      )}
      <button
        onClick={() => onRemove(a)}
        title="Remove from dashboard (does not touch the login)" aria-label={`Remove ${a.name} from dashboard`}
        className="relative grid size-8 place-items-center rounded-lg text-subtle-fg transition-colors hover:bg-bad/10 hover:text-bad"
      >
        <Trash2 className="size-3.5" />
      </button>
    </div>
  );

  const badge = (
    <>
      {a.plan && <Chip className={planClasses(a.plan)}>{a.plan}</Chip>}
      {!a.plan && a.planUnknown && <span title="Plan not detected yet, so some limits may be missing until the next live reading"><Chip tone="mute">Plan unknown</Chip></span>}
      {best && <span className="inline-flex items-center rounded-md bg-primary px-1.5 py-0.5 text-[11.5px] font-semibold text-primary-fg">Use next</span>}
    </>
  );

  const broken = a.status !== 'ok' || !a.windows?.length;
  const main = broken ? [] : mainWindows(a);
  const rest = broken ? [] : (a.windows ?? []).filter((w) => !main.includes(w));
  const weeklyPending = !broken && /^Team\b/i.test(a.plan ?? '') && !a.windows?.some((w) => w.key === 'seven_day');

  const header = (
    <div className="flex min-w-0 items-center gap-3">
      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-frame"><ProviderIcon provider={providerOf(a)} className="size-[18px]" title={false} /></span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2 text-base font-semibold tracking-tight">
          <span className="truncate">{a.name}</span>{badge}
        </div>
        <div className="mt-0.5 flex min-w-0 items-center gap-1 text-[12.5px] text-subtle-fg">
          <span className="grid size-3.5 shrink-0 place-items-center">{broken || a.stale ? <span className="size-[7px] rounded-full bg-warn" /> : isIdle(a) ? <span className="idle-dot !size-[7px]" title="Idle: nothing used in the current windows" /> : <span className="live-dot !size-[7px]" />}</span>
          <span className="truncate">{hasChats(a) ? `${chatSummary(a)} · ` : ''}{a.configDir}</span>
        </div>
      </div>
    </div>
  );

  if (broken) {
    const Icon = a.status === 'no_login' || a.status === 'expired' ? KeyRound : a.status === 'no_seat' ? UserX : a.status === 'error' ? WifiOff : TriangleAlert;
    const message = a.message || (a.status === 'ok' ? 'The server returned no usage windows for this account yet. It will retry on the next poll.' : 'No details were reported. It will retry on the next poll.');
    return (
      <article {...touch} onContextMenu={onContextMenu} className="relative border-t border-line px-5 py-5 first:border-t-0">
        <div className="flex flex-wrap items-start justify-between gap-3">
          {header}
          {actions}
        </div>
        <div className="mt-4 flex gap-3 rounded-xl bg-warn/10 p-4">
          <div className="grid size-9 shrink-0 place-items-center rounded-[10px] bg-warn/15 text-warn"><Icon className="size-4" /></div>
          <div className="min-w-0">
            <div className="text-sm font-semibold">{a.provider === 'cursor' && a.status === 'no_login' ? 'API key required' : a.provider === 'cursor' && a.status === 'expired' ? 'API key rejected' : a.status === 'no_login' ? 'CLI usage login missing' : a.status === 'expired' ? 'Login expired' : a.status === 'no_seat' ? 'No seat in the team' : 'Can’t read usage'}</div>
            <p className="mt-0.5 text-[13px] text-muted-fg">{message}{retryNote(a, now)}</p>
            {loginButton}
          </div>
        </div>
        {(a.sessions?.length ?? 0) > 0 && <div className="mt-4"><Chats a={a} /></div>}
        <div className="mt-4 empty:hidden"><DesktopNotes a={a} onRestart={onRestart} restarting={restarting} /></div>
      </article>
    );
  }

  return (
    <article {...touch} onContextMenu={onContextMenu} className="relative border-t border-line first:border-t-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-8 gap-y-5 px-5 py-5 md:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_auto]">
        <button
          onClick={() => setOpen((v) => !v)} aria-expanded={open}
          className="-m-1 min-w-0 rounded-lg p-1 text-left outline-offset-0"
        >
          {header}
        </button>
        <div className="flex items-center gap-1 md:col-start-3 md:row-start-1">
          {actions}
          <button onClick={() => setOpen((v) => !v)} aria-label={open ? `Hide details for ${a.name}` : `Show details for ${a.name}`} aria-expanded={open} className="grid size-8 place-items-center rounded-lg text-subtle-fg transition-colors hover:bg-frame hover:text-fg">
            <ChevronDown className={`size-4 transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
          </button>
        </div>
        <div className="col-span-2 grid min-w-0 gap-5 md:col-span-1 md:col-start-2 md:row-start-1">
          {a.stale && (
            <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg bg-warn/10 px-3 py-2 text-[12.5px]">
              <span className="font-semibold text-warn">Not live</span>
              <span className="min-w-0 flex-1 text-muted-fg">Last read {fmtAgo(now - a.fetchedAt)}{a.staleMessage ? `. ${a.staleMessage}` : '.'}{retryNote(a, now)}</span>
              {needsLogin && (
                <button disabled={signingIn} onClick={() => void signIn()} className="rounded-lg bg-primary px-3 py-1.5 text-xs font-semibold text-primary-fg transition-transform active:scale-[0.96] disabled:opacity-50">
                  {signingIn ? 'Opening…' : 'Sign in'}
                </button>
              )}
              {loginError && <span role="alert" className="basis-full text-xs text-bad">{loginError}</span>}
            </div>
          )}
          <div className={`grid gap-5 ${a.stale ? 'opacity-55' : ''}`}>
            {main.map((w) => <UsageBar key={w.key} w={w} label={shortLabel(w)} account={a} now={now} />)}
          </div>
          {weeklyPending && <p className="text-[12.5px] text-subtle-fg">Weekly limit: {needsLogin ? 'sign in to check it' : 'checked with the next usage update'}.</p>}
          <DesktopNotes a={a} onRestart={onRestart} restarting={restarting} />
        </div>
      </div>
      {open && (
        <div className="animate-fade grid gap-5 border-t border-line bg-frame/40 px-5 py-5 md:grid-cols-2">
          {hasChats(a) && (
            <div>
              <div className="mb-2 text-[12px] font-semibold text-muted-fg">Chats</div>
              <Chats a={a} />
            </div>
          )}
          <div className="min-w-0">
            {rest.length > 0 && <div className="mb-4 grid gap-3.5">{rest.map((w) => <Bar key={w.key} w={w} now={now} account={a} />)}</div>}
            <div className="text-[12px] font-semibold text-muted-fg">Folder</div>
            <p className="mt-1 truncate text-[12.5px] text-subtle-fg">{a.configDir}</p>
            {loginButton}
          </div>
        </div>
      )}
    </article>
  );
}
