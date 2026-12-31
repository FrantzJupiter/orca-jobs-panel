import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { assert, test } from 'orca/testing'
import { readProcs } from './procs'
import { stopJob } from './stop'

if (process.platform === 'win32') {
  test('Windows stops a job and its child, with a guard against a stale PID', async () => {
    const wrapper = spawn(process.execPath, ['-e', [
      'const { spawn } = require("node:child_process")',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" })',
      'console.log(child.pid)',
      'setInterval(() => {}, 1000)'
    ].join(';')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true
    })
    let childPid: number | undefined
    try {
      const [output] = await once(wrapper.stdout, 'data')
      childPid = Number(String(output).trim())
      const parentPid = wrapper.pid!
      const procs = readProcs()
      const startedAt = procs.get(parentPid)?.startedAt
      assert.ok(startedAt)
      assert.equal(procs.get(childPid)?.ppid, parentPid)
      assert.equal(await stopJob(parentPid, startedAt! - 120_000, true), 0)
      assert.equal(await stopJob(parentPid, startedAt!, true), 1)
      assert.throws(() => process.kill(parentPid, 0))
      assert.throws(() => process.kill(childPid!, 0))
    } finally {
      wrapper.kill()
      if (childPid && Number.isSafeInteger(childPid)) {
        try {
          process.kill(childPid)
        } catch {
          // The tree already stopped.
        }
      }
    }
  })
}
