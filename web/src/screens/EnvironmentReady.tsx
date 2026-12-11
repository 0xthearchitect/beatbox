import { useEffect, useState } from 'react';
import { Button, Card, Icon, Info, type IconName } from '../components';
import { call } from '../bridge/client';
import type { DiskView, EnvironmentView } from '../bridge/types';
import { remember } from '../chosen';
import { t } from '../i18n';
import { READY, likelyDisk, type Ready, type ReadyId } from '../ready';
import { navigate } from '../router';
import { ReadyPicture } from './ReadyPicture';

const gb = (mb: number) => String(Math.round((mb / 1024) * 10) / 10);
const size = (bytes: number) => (bytes < 1024 ** 3 ? `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB` : `${(bytes / 1024 ** 3).toFixed(1)} GB`);

/** The ready Environments, as cards; the picked one is `on`. Pressing it again lets go. */
export function ReadyCards({ on, onPick }: { on: ReadyId | null; onPick: (id: ReadyId | null) => void }) {
  return (
    <div className="bb-field">
      <span>{t('beatbox.environment.ready.title')}</span>
      <div className="bb-ready-grid">
        {(Object.keys(READY) as ReadyId[]).map((id) => (
          <button key={id} type="button" className={`bb-lab bb-ready${on === id ? ' on' : ''}`} aria-pressed={on === id}
                  onClick={() => onPick(on === id ? null : id)}>
            <span className="bb-ready-art"><ReadyPicture id={id} /></span>
            <b>{t(`beatbox.environment.ready.${id}`)}</b>
            <small>{t(`beatbox.environment.ready.${id}.what`)}</small>
          </button>
        ))}
      </div>
    </div>
  );
}

/** The disks there are, and the one picked; null while they load. */
export function useDisks() {
  const [disks, setDisks] = useState<DiskView[] | null>(null);
  const [disk, setDisk] = useState('');
  useEffect(() => {
    void call('disks.list').then((list) => { setDisks(list); setDisk(likelyDisk(list)); }).catch(() => setDisks([]));
  }, []);
  return { disks, disk, setDisk };
}

function Line({ depth, icon, name, meta }: { depth: number; icon: IconName; name: string; meta?: string }) {
  return (
    <li className="bb-ready-line" style={{ paddingLeft: depth * 26 }}>
      <Icon name={icon} size="sm" />
      <span>{name}</span>
      {meta ? <span className="bb-faint">{meta}</span> : null}
    </li>
  );
}

/** What picking `ready` makes, and what it needs from the person: a name and a disk. */
export function ReadySetup({ ready, name, onName, disks, disk, onDisk }: {
  ready: Ready; name: string; onName: (name: string) => void;
  disks: DiskView[] | null; disk: string; onDisk: (path: string) => void;
}) {
  const { file, machine } = ready;
  return (
    <div className="bb-env-pick">
      <Card title={t('beatbox.environment.ready.makes')}>
        <ul className="bb-ready-lines">
          <Line depth={0} icon="network" name={ready.network} meta={file.cidr} />
          <Line depth={1} icon="router" name={t('beatbox.nav.router')} />
          {file.nodes.map((node) => <Line key={node.node} depth={1} icon="monitor" name={node.node} meta={t('beatbox.environment.light_pc')} />)}
          <Line depth={1} icon="server" name={machine.name} meta={`${gb(machine.memory)} GB`} />
          {ready.services.map((service) => <Line key={service.name} depth={2} icon={service.icon} name={service.name} meta={service.program} />)}
          {Object.keys(file.dns).map((each) => <Line key={each} depth={1} icon="tag" name={each} meta={t('beatbox.environment.ready.name_inside')} />)}
        </ul>
      </Card>
      <Card>
        <div className="bb-ready-setup">
          <label className="bb-field" htmlFor="bb-ready-name">
            <span>{t('beatbox.environment.name')}</span>
            <input id="bb-ready-name" className="bb-input" value={name} onChange={(e) => onName(e.target.value)} />
          </label>
          <div className="bb-field">
            <span>{t('beatbox.environment.ready.disk_for', { machine: machine.name })} <Info text={t('beatbox.environment.ready.disk_info', { machine: machine.name })} /></span>
            {disks && !disks.length ? (
              <div className="bb-ready-nodisk">
                <span>{t('beatbox.environment.ready.no_disk')}</span>
                <Button size="sm" onClick={() => navigate('host/machine', { new: '1' })}>{t('beatbox.environment.ready.make_disk')}</Button>
              </div>
            ) : (
              <div className="bb-ready-disks" role="radiogroup" aria-label={t('beatbox.environment.ready.disk_for', { machine: machine.name })}>
                {(disks ?? []).map((each) => (
                  <button key={each.path} type="button" role="radio" aria-checked={disk === each.path}
                          className={disk === each.path ? 'on' : undefined} onClick={() => onDisk(each.path)}>
                    <span className="bb-ready-dot" aria-hidden="true" />
                    <span className="bb-mono">{each.name}</span>
                    <span className="bb-faint">{size(each.bytes)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
          <dl className="bb-ready-facts">
            <dt>{t('beatbox.environment.memory')} <Info text={t('beatbox.environment.ready.memory_info')} /></dt>
            <dd>{t('beatbox.environment.ready.up_to', { gb: gb(machine.memory) })}</dd>
            <dt>{t('beatbox.nav.programs')} <Info text={t('beatbox.environment.ready.programs_info')} /></dt>
            <dd>{ready.services.map((service) => service.program).filter((p, i, all) => all.indexOf(p) === i).join(' · ')}</dd>
            <dt>{t('beatbox.environment.ready.test')}</dt>
            <dd>{ready.test('').name}</dd>
          </dl>
        </div>
      </Card>
    </div>
  );
}

/** Servers here with a service never started, the first such service of each. A ready one starts that way. */
function useUnprepared(env: EnvironmentView) {
  const [found, setFound] = useState<{ server: string; machine: string; service: string }[]>([]);
  const servers = env.parts.filter((part) => part.type === 'server');
  const key = servers.map((part) => `${part.id}:${part.lifecycle}`).join(' ');
  useEffect(() => {
    let live = true;
    void Promise.all(servers.map(async (part) => {
      const outcome = await call('sandbox.act', { id: part.id, capability: 'service.list', arguments: {} }).catch(() => null);
      const listed = outcome?.ok ? (outcome.data as { services?: { service: string; state: string }[] }).services : undefined;
      const services = Array.isArray(listed) ? listed : [];
      const service = services.find((each) => each.state === 'created')?.service;
      const machine = env.parts.find((other) => part.drivenBy.includes(other.id) && other.type === 'host')?.name ?? part.name;
      return service ? [{ server: part.id, machine, service }] : [];
    })).then((each) => { if (live) setFound(each.flat()); });
    return () => { live = false; };
    // `key` stands for `servers`, which is a new array each render.
  }, [key]);
  return found;
}

/** "office still needs its programs", and the way to Prepare. */
export function NeedsPrograms({ env }: { env: EnvironmentView }) {
  const found = useUnprepared(env);
  if (!found.length) return null;
  return (
    <Card tone="amber">
      {found.map((each) => (
        <div key={each.server} className="bb-env-problem">
          <span>{t('beatbox.environment.ready.needs_programs', { machine: each.machine })}</span>
          <Button onClick={() => { remember('server', each.server); navigate('server/services', { prepare: each.service }); }}>
            {t('beatbox.environment.ready.prepare')}
          </Button>
        </div>
      ))}
    </Card>
  );
}
