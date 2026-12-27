import { it, expect } from 'vitest';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';

// Isolate CLI process signals, exit code and HTTP substitute from other suites.
it('runs independent rider lanes, duplicate acceptance, GPS, deadline and cleanup against substitute HTTP',async()=>{
  const {stdout}=await promisify(execFile)(process.execPath,['tests/support/cloud-http.js'],{timeout:55000});
  expect(stdout).toContain('All offline checks passed');
},60000);
