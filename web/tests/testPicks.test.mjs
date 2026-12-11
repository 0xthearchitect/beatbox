// src/testPicks.ts against a real srv: its DNS is named like the
// network, and comes first in the list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { transform } from 'rolldown/utils';

const source = readFileSync(new URL('../src/testPicks.ts', import.meta.url), 'utf8');
const { code } = await transform('testPicks.ts', source);
const picks = await import(`data:text/javascript,${encodeURIComponent(code)}`);

const service = (name, endpoints) => ({ key: `srv/${name}`, name, limit: null, web: picks.webOf(endpoints) });
const srv = [
  service('lan', [{ transport: 'udp', protocol: 'dns', port: 53 }]),
  service('email', []),
  service('data', []),
  service('site', [{ transport: 'tcp', protocol: 'http', port: 80 }]),
  service('redirect-to-https', [{ transport: 'tcp', protocol: 'http', port: 8080 }]),
];

test('a load is offered what a PC can open: running web first, then off ones, never the DNS', () => {
  assert.deepEqual(picks.pagesOf(srv).map((s) => s.name), ['site', 'redirect-to-https', 'email', 'data']);
});

test('nothing listed is off, not "no page"', () => {
  assert.equal(picks.webOf([]), null);
  assert.equal(picks.webOf([{ transport: 'udp' }]), false);
});

test('a load with no time gets two minutes, once', () => {
  const load = { kind: 'load', from: 'pc1', service: 'srv/site', up_to: 50 };
  assert.deepEqual(picks.withTime([load]), [load, { kind: 'keep', seconds: 120 }]);
  const kept = [load, { kind: 'keep', seconds: 30 }];
  assert.equal(picks.withTime(kept), kept);
  const cut = [{ kind: 'cut', node: 'srv-web' }];
  assert.equal(picks.withTime(cut), cut);
});
