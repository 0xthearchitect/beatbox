import { call } from './bridge/client';
import type { DiskView, TestShould, TestStep, TestStopIf } from './bridge/types';
import { plug } from './cable';
import { t } from './i18n';
import business from './labs/ready/business.json';
import site from './labs/ready/site.json';

/**
 * Environments that come made: a network file, one machine on a disk the
 * person already has, its Server's services and the test that goes with
 * them. Nothing is downloaded or installed here; the programs go in later
 * through Prepare, with the plan in sight.
 */

export type ReadyId = 'business' | 'site';
/** A network file as the Network page exports it; only what is read here is spelled out. */
type NetFile = Omit<typeof business, 'dns'> & { dns: Record<string, string> };

interface ReadyService {
  definition: string;
  name: string;
  /** The program it runs, as a person knows it. */
  program: string;
  icon: 'globe' | 'database';
  /** What the definition needs that has no default. */
  config: () => Record<string, unknown>;
}

export interface Ready {
  id: ReadyId;
  /** The network's name, also the start of the Environment's. */
  network: string;
  file: NetFile;
  machine: { name: string; memory: number; cpu: number; address: string };
  services: ReadyService[];
  /** Its test, once the Server exists: services are `server/name`. */
  test: (server: string) => { name: string; steps: TestStep[]; stop_if: TestStopIf[]; should: TestShould[]; watch: string[]; point_first: boolean };
}

/** A password nobody has to type: PostgreSQL wants one to start. */
function password() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes)).replace(/[+/=]/g, '');
}

export const READY: Record<ReadyId, Ready> = {
  business: {
    id: 'business',
    network: 'small-business',
    file: business,
    machine: { name: 'office', memory: 2048, cpu: 2, address: '10.20.0.20' },
    services: [
      { definition: 'nginx', name: 'site', program: 'nginx', icon: 'globe', config: () => ({}) },
      { definition: 'postgresql', name: 'data', program: 'PostgreSQL', icon: 'database', config: () => ({ database: 'data', user: 'app', initial_password: password() }) },
    ],
    test: (server) => {
      const key = `${server}/site`;
      return {
        name: t('beatbox.environment.tests.q.load', { service: 'site' }),
        steps: [{ kind: 'load', from: 'pc1', service: key, up_to: 60 }, { kind: 'keep', seconds: 120 }],
        stop_if: [{ kind: 'answers', service: key }],
        should: [{ kind: 'rate', service: key, rate: 50 }, { kind: 'fast', service: key, ms: 300 }],
        watch: [key],
        point_first: true,
      };
    },
  },
  site: {
    id: 'site',
    network: 'named-site',
    file: site,
    machine: { name: 'web', memory: 1024, cpu: 1, address: '10.30.0.20' },
    services: [{ definition: 'nginx', name: 'site', program: 'nginx', icon: 'globe', config: () => ({ https_port: 443 }) }],
    test: (server) => {
      const key = `${server}/site`;
      return {
        name: t('beatbox.environment.tests.q.cable'),
        steps: [
          { kind: 'cable', node: 'web', latency_ms: 80, loss_percent: 2 },
          { kind: 'load', from: 'reader', service: key, up_to: 10 },
          { kind: 'keep', seconds: 60 },
        ],
        stop_if: [],
        should: [{ kind: 'up', service: key }],
        watch: [key],
        point_first: true,
      };
    },
  },
};

/** The disk to offer first: one that says Ubuntu or Debian, else any. */
export function likelyDisk(disks: DiskView[]): string {
  return (disks.find((disk) => /ubuntu|debian/i.test(disk.name)) ?? disks[0])?.path ?? '';
}

async function act(id: string, capability: string, args: Record<string, unknown>) {
  const outcome = await call('sandbox.act', { id, capability, arguments: args });
  if (!outcome.ok) throw { reason: outcome.reason, message: capability };
  return outcome.data;
}

/**
 * Make `ready` as an Environment called `name`, its machine on `disk`.
 * All or nothing: a step that fails takes back what came before it.
 */
export async function makeReady(ready: Ready, name: string, disk: string): Promise<string> {
  const made: string[] = [];
  let environment = '';
  try {
    const file = ready.file;
    const net = await call('sandbox.create', {
      type: 'network', name: ready.network, cpu: 0, memory: 0,
      settings: { cidr: file.cidr, firewall: { default: file.firewall.default } }, uses: {},
    });
    made.push(net.id);
    await act(net.id, 'network.import', { state: file });
    const { name: machine, memory, cpu, address } = ready.machine;
    const host = await call('sandbox.create', {
      type: 'host', name: machine, cpu, memory,
      settings: { disk, network: 'none', agent: true, display: true }, uses: {},
    });
    made.push(host.id);
    // The address the file's name points at, so `office.local` finds it.
    await plug(host, net.id, 'sw1', address);
    const srv = await call('sandbox.create', {
      type: 'server', name: machine, cpu: 0, memory: 0, settings: {}, uses: { host: host.id, network: net.id },
    });
    made.push(srv.id);
    for (const service of ready.services) {
      await act(srv.id, 'service.create', { definition: service.definition, name: service.name, config: service.config() });
    }
    environment = (await call('environment.create', { name, parts: made })).id;
    await call('environment.test.save', { id: environment, test: { id: '', ...ready.test(srv.id) } });
    return environment;
  } catch (error) {
    if (environment) await call('environment.destroy', { id: environment }).catch(() => undefined);
    // Last made first: the Server leans on the machine, the machine on the network.
    for (const id of made.reverse()) {
      await call('sandbox.transition', { id, transition: 'destroy' }).catch(() => undefined);
    }
    throw error;
  }
}
