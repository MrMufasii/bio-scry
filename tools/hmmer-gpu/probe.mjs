// Print what WebGPU (Dawn under Node) offers on this machine.
import { create, globals } from 'webgpu';
Object.assign(globalThis, globals);
const gpu = create([]);
const ad = await gpu.requestAdapter({ powerPreference: 'high-performance' });
console.log(ad.info);
console.log([...ad.features]);
console.log('wg storage', ad.limits.maxComputeWorkgroupStorageSize,
  'max storage binding', ad.limits.maxStorageBufferBindingSize,
  'max buffer', ad.limits.maxBufferSize);
