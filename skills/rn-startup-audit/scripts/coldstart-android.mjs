#!/usr/bin/env node
// Cold-starts an installed Android app N times and reports first-frame and JS-start medians.
// usage: node coldstart-android.mjs <applicationId> [runs=10] | --self-test
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

export const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

export const parseTotalTime = (amOutput) => Number(amOutput.match(/TotalTime:\s*(\d+)/)?.[1] ?? NaN);

// ms from the launch intent to RN's `Running "<app>"` log line, from `logcat -v epoch`
export function parseJsStart(logcat, pkg) {
  let start;
  for (const line of logcat.split(/\r?\n/)) {
    const t = Number(line.match(/^\s*(\d+\.\d+)\s/)?.[1]);
    if (!t) continue;
    if (start === undefined && /START u\d+/.test(line) && line.includes(pkg)) start = t;
    else if (start !== undefined && /Running "/.test(line)) return Math.round((t - start) * 1000);
  }
  return NaN;
}

function selfTest() {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
  assert.equal(parseTotalTime('Status: ok\nTotalTime: 952\nWaitTime: 960'), 952);
  const log = [
    '  1732700000.100  1  1 I ActivityTaskManager: START u0 {flg=0x10000000 cmp=com.acme/.MainActivity}',
    '  1732700001.804  2  2 I ReactNativeJS: Running "Acme"',
  ].join('\n');
  assert.equal(parseJsStart(log, 'com.acme'), 1704);
  assert.ok(Number.isNaN(parseJsStart(log, 'com.other')));
  console.log('self-test ok');
}

const [pkg, runsArg = '10'] = process.argv.slice(2);
if (pkg === '--self-test') selfTest();
else if (!pkg) { console.error('usage: node coldstart-android.mjs <applicationId> [runs=10]'); process.exit(1); }
else {
  const adb = (...a) => execFileSync('adb', a, { encoding: 'utf8' });
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const activity = adb('shell', 'cmd', 'package', 'resolve-activity', '--brief', pkg).trim().split(/\r?\n/).pop();
  if (!activity.includes('/')) { console.error(`No launchable activity for ${pkg}. Is it installed?`); process.exit(1); }

  const frame = [];
  const js = [];
  for (let i = 1; i <= Number(runsArg); i++) {
    adb('shell', 'am', 'force-stop', pkg);
    sleep(1500);
    adb('logcat', '-c');
    const total = parseTotalTime(adb('shell', 'am', 'start', '-W', '-n', activity));
    let jsStart = NaN;
    for (let tries = 0; tries < 30 && Number.isNaN(jsStart); tries++) {
      sleep(500);
      jsStart = parseJsStart(adb('logcat', '-d', '-v', 'epoch', '-s', 'ActivityTaskManager:I', 'ActivityManager:I', 'ReactNativeJS:I'), pkg);
    }
    frame.push(total);
    if (!Number.isNaN(jsStart)) js.push(jsStart);
    console.log(`run ${i}: first frame ${total} ms, JS running ${Number.isNaN(jsStart) ? 'not seen' : `${jsStart} ms`}`);
  }

  const summary = (xs) => `median ${median(xs)} ms (min ${Math.min(...xs)}, max ${Math.max(...xs)}, n=${xs.length})`;
  console.log(`\nfirst native frame: ${summary(frame)}`);
  console.log(js.length ? `JS "Running":      ${summary(js)}` : 'JS "Running" line never appeared (console stripped in release?)');
}
