import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resourceRates, hostResources } from '../src/host-resources.ts';

test('CPU 与 I/O 使用连续样本的差值；首次采样、长时间中断和计数回退不报假零', () => {
  const a = { ms: 1000, cores: 2, total: 5000, idle: 2000, read: 4096, write: 1024 };
  const b = { ...a, ms: 3000, total: 9000, idle: 3000, read: 8192 };
  assert.equal(resourceRates(null, b).cpuUsed, null);
  assert.deepEqual(resourceRates(a,b), {cpuUsed: 75, cpuIdle: 25, readBps: 2048, writeBps: 0});
  assert.equal(resourceRates(a,{...b,ms: 60000}).readBps,null);
  assert.equal(resourceRates(a,{...b,read: 0}).readBps,null);
});
test('读取文件系统失败时保留节点和其他磁盘指标', () => {
  const r = hostResources('/does-not-exist/hub-metric-test');
  assert.ok(r.nodeId); assert.ok(r.volumes[0].total! > 0); assert.equal(r.volumes[1].percent,null);
});
