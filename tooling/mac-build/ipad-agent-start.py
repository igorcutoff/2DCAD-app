#!/usr/bin/env python3
"""Starts 2DCAD on the iPad with Agent Access on, from this Mac (paired with the iPad in Xcode), so an agent can work
there with nobody at the iPad; optionally copies a part or assembly file into the app first and opens it.

    python3 ipad-agent-start.py [FILE] [--device NAME]

The iPad must be unlocked (once 2DCAD is up with Agent Access on, it does not lock by itself while 2DCAD is in front).
Then: python3 app/agent/2dcad_mcp.py --ipad, or calls through its IPadBridge.
"""
import argparse, json, os, shutil, subprocess, sys, tempfile

APP_ID = 'com.igorcutoff.twodcadcam'


def ctl(*args):
    out = tempfile.mkdtemp(prefix='2dcad-ipad-')
    try:
        r = subprocess.run(['xcrun', 'devicectl', '--json-output', os.path.join(out, 'r.json'), '-q', *args], capture_output=True, text=True, timeout=300)
        try:
            j = json.load(open(os.path.join(out, 'r.json'), encoding='utf-8'))
        except (OSError, ValueError):
            sys.exit(f'devicectl failed: {(r.stderr or r.stdout).strip()[:400]}')
        if j.get('error'):
            e = j['error']; sys.exit('devicectl: ' + str(e.get('userInfo', {}).get('NSLocalizedDescription', {}).get('string') or e))
        return j.get('result') or {}
    finally:
        shutil.rmtree(out, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0]); ap.add_argument('file', nargs='?'); ap.add_argument('--device', default='')
    a = ap.parse_args(); want = a.device.lower()
    devs = [d for d in ctl('list', 'devices').get('devices', []) if (d.get('connectionProperties') or {}).get('tunnelState') == 'connected'
            and (d.get('hardwareProperties') or {}).get('platform') == 'iOS'
            and (not want or any(want in str(x).lower() for x in ((d.get('deviceProperties') or {}).get('name'), d.get('identifier'))))]
    if len(devs) != 1:
        sys.exit('No iPad connected to this Mac.' if not devs else 'Several devices are connected: name one with --device.')
    dev = devs[0]['identifier']; name = (devs[0].get('deviceProperties') or {}).get('name')
    args = ['-agentAccess', 'YES']
    if a.file:
        base = os.path.basename(a.file)
        ctl('device', 'copy', 'to', '--device', dev, '--domain-type', 'appDataContainer', '--domain-identifier', APP_ID,
            '--source', a.file, '--destination', f'Documents/AgentInbox/{base}')
        args += ['-agentOpen', base]; print(f'copied {base} to 2DCAD on {name}')
    ctl('device', 'process', 'launch', '--device', dev, '--terminate-existing', APP_ID, '--', *args)
    print(f'2DCAD started on {name} with Agent Access on' + (f', opening {os.path.basename(a.file)}' if a.file else ''))


if __name__ == '__main__':
    main()
