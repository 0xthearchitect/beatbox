// The ready Environments' network files against src/ready.ts: the name
// inside must find the machine, at an address nothing else holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const recipes = read('../src/ready.ts');
const inside = (cidr, address) => {
  const [base, bits] = cidr.split('/');
  const n = (ip) => ip.split('.').reduce((sum, part) => sum * 256 + Number(part), 0);
  const mask = 2 ** 32 - 2 ** (32 - Number(bits));
  return (n(base) & mask) === (n(address) & mask);
};

for (const id of ['business', 'site']) {
  test(`${id}: its name points at its machine, alone at that address`, () => {
    const file = JSON.parse(read(`../src/labs/ready/${id}.json`));
    assert.equal(file.format, 'beatbox-network');
    const names = Object.entries(file.dns);
    assert.equal(names.length, 1);
    const [, address] = names[0];
    assert.ok(inside(file.cidr, address), `${address} is outside ${file.cidr}`);
    assert.ok(recipes.includes(`address: '${address}'`), `no machine in ready.ts at ${address}`);
    const taken = [...file.nodes.map((node) => node.address), ...file.routers.flatMap((r) => r.networks.map((net) => net.address))];
    assert.ok(!taken.includes(address), `${address} is already a PC's or the router's`);
    assert.equal(new Set(file.nodes.map((node) => node.node)).size, file.nodes.length);
  });
}
