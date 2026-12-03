import { useEffect, useRef, useState } from 'react';
import { Info, PortInput, Segmented, Usage } from '../components';
import { bytes } from '../components/FilePicker';
import { t } from '../i18n';
import { act, bag, useOthers, type Server, type Service } from './Server';

/** What a service may use, as the engine keeps it; a key left out is no limit. */
export interface Limits { memory_mb?: number; cpu?: number; tasks?: number }

/** Limits from a `service.list` row. */
export const limitsOf = (value: unknown): Limits => {
  const row = bag(value);
  const number = (key: string) => (typeof row[key] === 'number' ? row[key] as number : undefined);
  return { memory_mb: number('memory_mb'), cpu: number('cpu'), tasks: number('tasks') };
};

const limited = (limits: Limits) => limits.memory_mb != null || limits.cpu != null || limits.tasks != null;

/** As `service.configure` takes them: null takes a limit off. */
export const limitsArgument = (limits: Limits) => ({
  memory_mb: limits.memory_mb ?? null, cpu: limits.cpu ?? null, tasks: limits.tasks ?? null,
});

// The engine's own bounds (crates/server/src/limits.rs).
const MEMORY_MB = { min: 32, max: 1 << 20 };
const TASKS = { min: 4, max: 1_000_000 };
const within = (value: number | undefined, { min, max }: { min: number; max: number }) =>
  value == null || (Number.isInteger(value) && value >= min && value <= max);
export const limitsValid = (limits: Limits) => within(limits.memory_mb, MEMORY_MB) && within(limits.tasks, TASKS);

// The field holds text; an empty one is NaN until a number is typed.
const shown = (value: number) => (Number.isNaN(value) ? '' : String(value));
const typed = (value: string) => (value === '' ? Number.NaN : Number(value));

const MB = 1024 * 1024;

function coresWord(cores: number) {
  if (cores === 0.5) return t('beatbox.srv.limits.half');
  if (cores === 1) return t('beatbox.srv.limits.one');
  if (cores === 2) return t('beatbox.srv.limits.two');
  return t('beatbox.srv.limits.cores', { count: cores });
}

/** The name of the machine the Server runs its services on. */
function useMachine(srv: Server) {
  return useOthers('host').find((each) => each.id === bag(srv.server?.config.uses).host)?.name ?? '';
}

interface Room { can?: boolean; total_mb?: number; free_mb?: number; cores?: number }

function useRoom(srv: Server) {
  const [room, setRoom] = useState<Room>({});
  useEffect(() => {
    void act(srv.id, 'server.room').then((said) => setRoom(said as Room), () => setRoom({}));
  }, [srv.id]);
  return room;
}

/**
 * What a running service uses now, against its limits. Read every 3s
 * while the page shows; nothing at all when its machine can't say.
 */
export function Uses({ srv, service }: { srv: Server; service: Service }) {
  const machine = useMachine(srv);
  const room = useRoom(srv);
  const [now, setNow] = useState<{ memory: number; cores: number | null } | null>(null);
  // Processor time is a running total: the share used is the step between two reads.
  const last = useRef<{ cpu: number; at: number } | null>(null);

  useEffect(() => {
    last.current = null;
    setNow(null);
    let reading = false;
    const read = () => {
      if (document.hidden || reading) return;
      reading = true;
      void act(srv.id, 'service.usage', { service: service.name }).then((said) => {
        if (said.kept !== true) { setNow(null); return; }
        const cpu = Number(said.cpu_usec);
        const at = Number(said.at_usec);
        const before = last.current;
        last.current = { cpu, at };
        setNow({ memory: Number(said.memory), cores: before && at > before.at ? (cpu - before.cpu) / (at - before.at) : null });
      }, () => setNow(null)).finally(() => { reading = false; });
    };
    read();
    const timer = window.setInterval(read, 3000);
    return () => window.clearInterval(timer);
  }, [srv.id, service.name, service.pid]);

  if (!now) return null;
  const { memory_mb: memoryMb, cpu } = service.limits;
  const memoryOf = memoryMb ?? room.total_mb;
  const memoryRatio = memoryOf ? now.memory / (memoryOf * MB) : 0;
  const coresOf = cpu ?? room.cores;
  const cpuRatio = now.cores != null && coresOf ? now.cores / coresOf : 0;
  // Colour only under a limit: near it is worth seeing, the machine's whole is not.
  const tone = (ratio: number, held: boolean) => (!held ? undefined : ratio >= 0.85 ? 'amber' : 'mint');
  return (
    <div className="bb-srv-sidepart bb-srv-uses">
      <small>{t('beatbox.srv.uses.title')} <Info text={t('beatbox.srv.uses.about')} /></small>
      <Usage label={t('beatbox.srv.uses.memory')} value={bytes(now.memory)} ratio={memoryRatio} tone={tone(memoryRatio, memoryMb != null)}
             of={memoryMb != null ? t('beatbox.srv.uses.of', { limit: `${memoryMb} MB` }) : memoryOf ? t('beatbox.srv.uses.of_machine') : undefined} />
      {now.cores != null ? (
        <Usage label={t('beatbox.srv.uses.cpu')} value={`${Math.round(cpuRatio * 100)}%`} ratio={cpuRatio} tone={tone(cpuRatio, cpu != null)}
               of={cpu != null ? t('beatbox.srv.uses.of', { limit: coresWord(cpu).toLocaleLowerCase() }) : t('beatbox.srv.uses.of_machine')} />
      ) : null}
      {limited(service.limits) && machine ? <span className="bb-faint">{t('beatbox.srv.uses.kept', { machine })}</span> : null}
    </div>
  );
}

const CORES = [0.5, 1, 2];

/** The Limits part of Edit settings. */
export function LimitsFields({ srv, value, onChange }: { srv: Server; value: Limits; onChange: (limits: Limits) => void }) {
  const machine = useMachine(srv);
  const room = useRoom(srv);
  // A limit it can't keep can still be taken off, never put on.
  const cannot = room.can === false;
  const none = t('beatbox.srv.limits.none');
  const upTo = t('beatbox.srv.limits.up_to');
  const cores = value.cpu != null && !CORES.includes(value.cpu) ? [...CORES, value.cpu] : CORES;

  return (
    <div className="bb-srv-limits">
      <div className="bb-srv-limitshead">
        <b>{t('beatbox.srv.limits.title')} <Info text={t('beatbox.srv.limits.about')} /></b>
        {room.total_mb != null && room.free_mb != null && machine ? (
          <span className="bb-faint">{t('beatbox.srv.limits.room', { machine, total: bytes(room.total_mb * MB), free: bytes(room.free_mb * MB) })}</span>
        ) : null}
      </div>
      {cannot ? <div className="bb-srv-limitsno">{t('beatbox.srv.limits.cannot', { machine })}</div> : null}
      <div className="bb-srv-limitsgrid">
        <span>{t('beatbox.srv.uses.memory')}</span>
        <span className="bb-srv-limitsrow">
          <Segmented label={t('beatbox.srv.uses.memory')} disabled={cannot && value.memory_mb == null} value={value.memory_mb == null ? 'none' : 'up'}
                     options={[{ value: 'none', label: none }, { value: 'up', label: upTo }]}
                     onChange={(pick) => onChange({ ...value, memory_mb: pick === 'none' ? undefined : value.memory_mb ?? 256 })} />
          {value.memory_mb != null && !cannot ? <>
            <PortInput id="bb-limit-memory" label={t('beatbox.srv.limits.memory_mb')} {...MEMORY_MB} defaultPort={256}
                       value={shown(value.memory_mb)} onChange={(mb) => onChange({ ...value, memory_mb: typed(mb) })} />
            <span className="bb-faint">MB</span>
          </> : null}
        </span>
        <span>{t('beatbox.srv.uses.cpu')}</span>
        <Segmented label={t('beatbox.srv.uses.cpu')} disabled={cannot && value.cpu == null} value={value.cpu == null ? 'none' : String(value.cpu)}
                   options={[{ value: 'none', label: none }, ...cores.map((each) => ({ value: String(each), label: coresWord(each) }))]}
                   onChange={(pick) => onChange({ ...value, cpu: pick === 'none' ? undefined : Number(pick) })} />
        <span>{t('beatbox.srv.limits.tasks')}</span>
        <span className="bb-srv-limitsrow">
          <Segmented label={t('beatbox.srv.limits.tasks')} disabled={cannot && value.tasks == null} value={value.tasks == null ? 'none' : 'up'}
                     options={[{ value: 'none', label: none }, { value: 'up', label: upTo }]}
                     onChange={(pick) => onChange({ ...value, tasks: pick === 'none' ? undefined : value.tasks ?? 128 })} />
          {value.tasks != null && !cannot ? (
            <PortInput id="bb-limit-tasks" label={t('beatbox.srv.limits.tasks')} {...TASKS} defaultPort={128}
                       value={shown(value.tasks)} onChange={(tasks) => onChange({ ...value, tasks: typed(tasks) })} />
          ) : null}
        </span>
      </div>
    </div>
  );
}

/** The memory a service that ran out of it is offered next: twice what it had. */
export const raisedMemory = (service: Service) => (service.limits.memory_mb ?? 0) * 2 || undefined;
