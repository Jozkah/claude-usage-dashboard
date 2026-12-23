import type { Account } from '../lib/types';

export type Provider = 'claude' | 'codex' | 'grok' | 'cursor' | 'opencode';

export const providerOf = (a: Pick<Account, 'provider'>): Provider => (a.provider === 'codex' ? 'codex' : a.provider === 'grok' ? 'grok' : a.provider === 'cursor' ? 'cursor' : a.provider === 'opencode' ? 'opencode' : 'claude');

/** What the service of an account is called in texts. */
export const PRODUCT: Record<Provider, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build', cursor: 'Grok Build desktop', opencode: 'OpenCode' };

const NAMES: Record<Provider, string> = { claude: 'Claude Code account', codex: 'Codex (ChatGPT) account', grok: 'Grok Build CLI account', cursor: 'Grok Build desktop account', opencode: 'OpenCode account' };

/** Service marks (LobeHub icon set, MIT; the marks belong to Anthropic and OpenAI) served from /icons. */
export function ProviderIcon({ provider, className = 'size-4', title = true }: { provider: Provider; className?: string; title?: boolean }) {
  const label = NAMES[provider];
  return (
    <img
      src={`/icons/${provider}.svg`}
      alt={label}
      title={title ? label : undefined}
      width={24}
      height={24}
      draggable={false}
      className={`${className} shrink-0 ${provider === 'claude' ? '' : 'rounded-[22%] outline outline-1 -outline-offset-1 outline-white/10'}`}
    />
  );
}
