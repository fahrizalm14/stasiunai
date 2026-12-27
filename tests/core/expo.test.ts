import { expect, test } from 'bun:test';
import { createFakePlatform } from '../../src/platform/fake.js';
import { detectServers, expoProject, hasExpo } from '../../src/core/dev-server/detect.js';
import { expoAddress, expoEndpoint } from '../../src/core/dev-server/expo.js';

test('Expo detection checks the actual dependency in each project and saved script', async () => {
  expect(hasExpo({ scripts: { start: 'expo start' } })).toBe(false);
  expect(hasExpo({ dependencies: { 'expo-router': '1' } })).toBe(false);
  expect(hasExpo({ devDependencies: { expo: '~52' } })).toBe(true);
  const platform = createFakePlatform({ files: {
    '/p/apps/mobile/package.json': JSON.stringify({ dependencies: { expo: '*' } }),
    '/p/apps/testapp/package.json': JSON.stringify({ dependencies: { expo: '*' }, scripts: { start: 'expo start --localhost' } }),
  } });
  const commands = await detectServers(platform, '/p');
  expect(commands.map(item => item.command)).toEqual(['./node_modules/.bin/expo start', 'npm run start']);
  expect((await expoProject(platform, '/p/apps/testapp', ['npm', 'run', 'start']))?.localOnly).toBe(true);
  expect(await expoProject(platform, '/p', ['npm', 'start'])).toBeUndefined();
});

test('only private IPv4 Expo Go addresses with valid ports become QR payloads', async () => {
  const platform = createFakePlatform();
  for (const host of ['192.168.1.10', '10.0.0.5', '172.31.0.9']) {
    const endpoint = expoEndpoint('› Metro waiting on exp://' + host + ':8082');
    expect(await expoAddress(platform, endpoint!)).toBe('exp://' + host + ':8082');
  }
  for (const input of ['evil.test:8081', '192.168.1.1:8081?token=abc', '10.0.0.1:99999', '10.0.0.999:8081', '172.32.0.1:80']) {
    expect(expoEndpoint('exp://' + input)).toBeNull();
  }
  expect(await expoAddress(platform, expoEndpoint('exp://localhost:8081')!)).toBe('');
});

test('LAN discovery skips tunnels and inactive interfaces and handles missing networks', async () => {
  const platform = createFakePlatform();
  const endpoint = { host: '', port: 8083, localOnly: false };
  let stdout = 'utun0: flags\n inet 10.2.2.2 netmask foo\nen1: flags\n inet 192.168.0.1 netmask foo\n status: inactive\n';
  platform.proc.run = async (cmd, args) => {
    expect([cmd, args]).toEqual(['/sbin/ifconfig', ['-a']]);
    return { stdout, stderr: '', signal: null, code: 0, truncated: false };
  };
  expect(await expoAddress(platform, endpoint)).toBe('');
  stdout += 'en0: flags\n inet 192.168.2.3 netmask foo\n status: active\n';
  expect(await expoAddress(platform, endpoint)).toBe('exp://192.168.2.3:8083');
  platform.proc.run = async () => { throw new Error('offline'); };
  expect(await expoAddress(platform, endpoint)).toBe('');
});
