"""Why is the native engine slower than today's engine on the PC (performance plan 3.5, Windows report after 20c)?

On the Mac mini the native engine runs the recorded calls of the owner's a customer part and jg 1.8x faster than today's engine (the
WebAssembly OpenCascade, recorded on the same machine); on the PC (i9-9900K) the app found it 0.78x and 0.82x. This runs
bench.py on bench recordings (bench-record.mjs) again and again in fresh processes, each with one setting changed, so the
setting that matters shows in one table:
  plain           as the app's engine runs today, one core
  parallel        OpenCascade's parallel mode (the app's engine runs this way)
  MMGT_OPT=1      OpenCascade's own memory manager instead of the C library's malloc (read when OpenCascade loads)
  MMGT_OPT=2      the TBB memory manager, where OpenCascade was built with it
Before that: a plain Python loop (how fast this machine runs ordinary code, to compare machines) and what is loaded.
Nothing is changed; pc-speed.json is written beside this script's first recording.

    ~/2DCADCAM-native/env/bin/python pc-speed.py <bench folder> [<bench folder> ...]
Windows:
    %USERPROFILE%\\2DCADCAM-native\\env\\Scripts\\python.exe native-engine\\tools\\pc-speed.py <bench folder> ...
"""
import json, os, re, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
SETTINGS = [('plain', [], {}), ('parallel', ['--parallel'], {}), ('MMGT_OPT=1', [], {'MMGT_OPT': '1'}),
            ('MMGT_OPT=1 parallel', ['--parallel'], {'MMGT_OPT': '1'}), ('MMGT_OPT=2', [], {'MMGT_OPT': '2'})]
LINE = re.compile(r'today ([\d.]+) s, native(?: \(parallel\))? ([\d.]+) s')


def python_loop():
    t = time.perf_counter(); s = 0
    for i in range(5_000_000): s += i * i % 7
    return round((time.perf_counter() - t) * 1000)


def loaded():
    """OpenCascade's version and the libraries that decide its speed, as this process loads them."""
    out = {'python': sys.version.split()[0], 'platform': sys.platform, 'cores': os.cpu_count(), 'MMGT_OPT': os.environ.get('MMGT_OPT')}
    try:
        import OCP; out['OCP'] = getattr(OCP, '__version__', '?')
    except Exception as e: out['OCP_error'] = str(e)[:100]
    if os.name == 'nt':
        import ctypes
        k = ctypes.WinDLL('kernel32'); k.GetModuleHandleW.restype = ctypes.c_void_p
        names = ['tbb12.dll', 'tbb.dll', 'tbbmalloc.dll', 'tbbmalloc_proxy.dll', 'TKernel.dll', 'jemalloc.dll', 'ucrtbase.dll', 'vcruntime140.dll']
        out['dlls'] = {n: bool(k.GetModuleHandleW(n)) for n in names}
        try:
            import OCP as _o; d = os.path.dirname(_o.__file__)
            libs = [f for f in os.listdir(os.path.join(os.path.dirname(d), 'cadquery_ocp.libs')) if re.search(r'tbb|malloc|TKernel', f, re.I)] if os.path.isdir(os.path.join(os.path.dirname(d), 'cadquery_ocp.libs')) else []
            out['ocp_libs'] = libs
        except Exception as e: out['ocp_libs_error'] = str(e)[:100]
    else:
        try:
            import OCP as _o; d = os.path.dirname(_o.__file__)
            out['ocp_dir'] = d
        except Exception: pass
    return out


def run(folder, args, env):
    e = dict(os.environ); e.pop('MMGT_OPT', None); e.update(env)
    t = time.perf_counter()
    p = subprocess.run([sys.executable, os.path.join(HERE, 'bench.py'), folder, *args], capture_output=True, text=True, env=e)
    wall = time.perf_counter() - t
    m = None
    for line in (p.stdout or '').splitlines()[::-1]:
        m = LINE.search(line)
        if m: break
    if not m: return {'error': ((p.stderr or '') + (p.stdout or ''))[-300:].strip(), 'wall_s': round(wall, 1)}
    return {'today_s': float(m.group(1)), 'native_s': float(m.group(2)), 'ratio': round(float(m.group(1)) / float(m.group(2)), 2), 'wall_s': round(wall, 1)}


def main():
    folders = [os.path.abspath(f) for f in sys.argv[1:]]
    if not folders: print(__doc__); sys.exit(1)
    info = loaded(); info['python_loop_ms'] = python_loop()
    print('this machine:', json.dumps(info))
    res = {'machine': info, 'runs': {}}
    for f in folders:
        name = os.path.basename(f.rstrip('/\\')); res['runs'][name] = {}
        for label, args, env in SETTINGS:
            r = run(f, args, env); res['runs'][name][label] = r
            print(f"{name:24} {label:22} " + (f"today {r['today_s']:.2f} s, native {r['native_s']:.2f} s, native {r['ratio']}x as fast (process {r['wall_s']} s)" if 'error' not in r else f"error: {r['error']}"), flush=True)
    out = os.path.join(folders[0], 'pc-speed.json')
    with open(out, 'w') as fh: json.dump(res, fh, indent=1)
    print('written', out)


if __name__ == '__main__':
    main()
