import { Check, ChevronsUpDown, Plus } from 'lucide-react';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/animate-ui/components/radix/dropdown-menu';
import type { EnvironmentView } from '../bridge/types';
import { t } from '../i18n';
import { navigate } from '../router';
import { Cube } from './Cube';

const running = (env: EnvironmentView) => env.parts.filter((part) => part.lifecycle === 'running').length;

function Tile({ env, size }: { env: EnvironmentView; size: 'sm' | 'md' }) {
  const lit = running(env) > 0;
  return (
    <span className={`flex shrink-0 items-center justify-center rounded-lg ${size === 'md' ? 'size-8' : 'size-7'} ${lit ? 'bg-[var(--bb-color-mint-wash)]' : 'bg-accent'}`}>
      <Cube size={size === 'md' ? 18 : 16} tone={lit ? 'mint' : 'slate'} />
    </span>
  );
}

const counted = (env: EnvironmentView) => t('beatbox.environment.on_count', { on: running(env), count: env.parts.length });

/** The card at the top of the rail's Environment group, as the machine switcher is for machines. */
export function EnvironmentSwitcher({ list, chosen, choose }: {
  list: EnvironmentView[] | null;
  chosen: EnvironmentView | null;
  choose: (id: string) => void;
}) {
  if (list === null) return null;
  const pick = (id: string) => {
    choose(id);
    navigate('environment/overview');
  };
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button type="button"
                aria-label={chosen ? t('beatbox.environment.change', { name: chosen.name }) : t('beatbox.environment.new')}
                className="bg-secondary hover:bg-sidebar-accent data-[state=open]:bg-sidebar-accent mt-0.5 mb-1.5 flex w-full items-center gap-2.5 rounded-lg border p-2 text-left transition-colors">
          {chosen ? <Tile env={chosen} size="md" /> : (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-dashed">
              <Plus className="size-4" />
            </span>
          )}
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[13.5px] font-semibold">{chosen ? chosen.name : t('beatbox.environment.none')}</span>
            <span className="text-muted-foreground truncate text-xs">{chosen ? counted(chosen) : t('beatbox.switcher.make_one')}</span>
          </span>
          <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="start" sideOffset={8} className="w-72 rounded-lg">
        <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">{t('beatbox.environment.heading')}</DropdownMenuLabel>
        {list.map((env) => (
          <DropdownMenuItem key={env.id} className="gap-2.5 p-2" onSelect={() => pick(env.id)}>
            <Tile env={env} size="sm" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-[13.5px] font-medium">{env.name}</span>
              <span className="text-muted-foreground text-xs">{counted(env)}</span>
            </span>
            {env.id === chosen?.id ? <Check className="text-foreground" /> : null}
          </DropdownMenuItem>
        ))}
        {list.length ? <DropdownMenuSeparator /> : null}
        <DropdownMenuItem className="gap-2.5 p-2" onSelect={() => navigate('environment/overview', { new: '1' })}>
          <span className="flex size-7 items-center justify-center rounded-lg border border-dashed">
            <Plus className="size-3.5" />
          </span>
          <span className="text-muted-foreground text-[13.5px]">{t('beatbox.environment.new')}</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
