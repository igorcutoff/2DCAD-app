# Packs the native engine's runtime for the Mac (performance plan 6.2): a standalone Python with OpenCascade (OCP), the
# VTK libraries OCP links, and numpy, trimmed to what the engine loads. No 2DCAD code: the engine's own two files
# (native-engine/engine/server.py, kernel_native.py) ship inside the app; the runtime is downloaded by the app from the
# public repo igorcutoff/2DCAD-engine (one release per runtime, one file per platform), checked against the SHA-256
# the app carries, and kept in ~/Library/Application Support/2DCAD/runtime/<RUNTIME>.
#   python3 make-engine.py arm64      (Apple Silicon, from the development engine in ~/2DCADCAM-native)
#   python3 make-engine.py x86_64     (Intel, from ~/2DCADCAM-native/intel: python/ and site/)
# Writes ~/2DCADCAM-native/runtime/mac-<arch>/ (the folder) and ~/2DCADCAM-native/runtime/2dcad-runtime-<RUNTIME>-mac-<arch>.tar.xz
# with its .sha256, and prints the line for the app's runtime table (mac-build/build-macapp.py RUNTIMES).
#
# OCP links 57 of VTK's libraries (its viewer, which the engine never opens, is built in), so those come along, but not
# the rest of VTK, matplotlib or Pillow: about 600 MB unpacked instead of 1 GB.
import hashlib, json, lzma, os, platform, re, shutil, subprocess, sys, tarfile

RUNTIME = 'rt1'  # bump when anything in the runtime changes (new OCP, Python, numpy, or a patched OpenCascade)
ARCH = (sys.argv[1:] or [platform.machine()])[0]
if ARCH not in ('arm64', 'x86_64'): sys.exit('make-engine.py arm64|x86_64')
HOME = os.environ.get('NATIVE_HOME') or os.path.join(os.path.expanduser('~'), '2DCADCAM-native')
BASE = HOME if ARCH == 'arm64' else os.path.join(HOME, 'intel')
SP = os.path.join(HOME, 'env', 'lib', 'python3.12', 'site-packages') if ARCH == 'arm64' else os.path.join(BASE, 'site')
pyarch = 'aarch64' if ARCH == 'arm64' else 'x86_64'
PYS = [os.path.join(BASE, 'python', d) for d in sorted(os.listdir(os.path.join(BASE, 'python'))) if re.match(rf'cpython-3\.12\.\d+-macos-{pyarch}-none$', d)]
if not PYS or not os.path.isdir(SP): sys.exit(f'No {ARCH} engine to pack in {BASE} (python/cpython-3.12.*-macos-{pyarch}-none and its packages)')
PY = PYS[-1]
OUTDIR = os.path.join(HOME, 'runtime'); OUT = os.path.join(OUTDIR, f'mac-{ARCH}')
ENGINE = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'native-engine', 'engine'))

def run(*a): return subprocess.run(a, capture_output=True, text=True).stdout

os.makedirs(OUTDIR, exist_ok=True)
tmp = OUT + '.new'
shutil.rmtree(tmp, ignore_errors=True)
shutil.copytree(PY, os.path.join(tmp, 'python'), symlinks=True)
dst = os.path.join(tmp, 'python', 'lib', 'python3.12', 'site-packages')
for pkg in ('OCP', 'numpy'): shutil.copytree(os.path.join(SP, pkg), os.path.join(dst, pkg), symlinks=True)
for d in os.listdir(SP):  # each part's licence comes along (its dist-info folder)
    if re.match(r'(cadquery_ocp|numpy|vtk)-[\d.]+\.dist-info$', d): shutil.copytree(os.path.join(SP, d), os.path.join(dst, d))

# The VTK libraries OCP loads (its rpath is ../vtkmodules/.dylibs), followed through their own links.
V = os.path.join(SP, 'vtkmodules', '.dylibs'); os.makedirs(os.path.join(dst, 'vtkmodules', '.dylibs'))
todo = [os.path.join(SP, 'OCP', f) for f in os.listdir(os.path.join(SP, 'OCP')) if f.endswith('.so')]
todo += [os.path.join(SP, 'OCP', '.dylibs', f) for f in os.listdir(os.path.join(SP, 'OCP', '.dylibs'))]
seen, need = set(), set()
while todo:
    f = todo.pop()
    if f in seen: continue
    seen.add(f)
    for m in re.findall(r'@(?:rpath|loader_path)/(\S+)', run('otool', '-L', f)):
        p = os.path.join(V, os.path.basename(m))
        if os.path.exists(p) and p not in seen: need.add(p); todo.append(p)
for p in need: shutil.copy2(p, os.path.join(dst, 'vtkmodules', '.dylibs'))
# The Python's own tests, IDLE and Tk are never used by the engine.
for d in ('test', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip'):
    shutil.rmtree(os.path.join(tmp, 'python', 'lib', 'python3.12', d), ignore_errors=True)
for a, ds, fs in os.walk(tmp):  # no compiled leftovers of this machine's runs
    for d in [d for d in ds if d == '__pycache__']: shutil.rmtree(os.path.join(a, d)); ds.remove(d)
with open(os.path.join(tmp, 'RUNTIME'), 'w') as f: f.write(f'{RUNTIME} mac-{ARCH}\n')

# Check it on its own with the engine's code (no outside environment): only where this Mac can run it.
py = os.path.join(tmp, 'python', 'bin', 'python3')
r = subprocess.run([py, '-E', '-s', '-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import kernel_native, OCP; from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox; '
                    'print(round(kernel_native.volume_of(BRepPrimAPI_MakeBox(1, 2, 3).Shape()), 6))', ENGINE],
                   capture_output=True, text=True, env={'PATH': '/usr/bin:/bin', 'HOME': os.path.expanduser('~')}, cwd='/')
checked = r.stdout.strip() == '6.0'
if not checked and 'Bad CPU type' not in r.stderr: sys.exit(f'The packed runtime did not run: {r.stdout}{r.stderr}')
shutil.rmtree(OUT, ignore_errors=True); os.rename(tmp, OUT)

# The download: one .tar.xz, its top folder the runtime itself.
name = f'2dcad-runtime-{RUNTIME}-mac-{ARCH}.tar.xz'; arc = os.path.join(OUTDIR, name)
with tarfile.open(arc + '.part', 'w:xz', preset=6) as t: t.add(OUT, arcname=f'{RUNTIME}-mac-{ARCH}')
os.replace(arc + '.part', arc)
h = hashlib.sha256()
with open(arc, 'rb') as f:
    for b in iter(lambda: f.read(1 << 20), b''): h.update(b)
size = sum(os.path.getsize(os.path.join(a, f)) for a, _, fs in os.walk(OUT) for f in fs if not os.path.islink(os.path.join(a, f)))
with open(arc + '.sha256', 'w') as f: f.write(f'{h.hexdigest()}  {name}\n')
print(f'{OUT}: {len(need)} VTK libraries, {size / 1e6:.0f} MB, {"checked" if checked else "NOT run (this Mac cannot run " + ARCH + ")"}')
print(f'{arc}: {os.path.getsize(arc) / 1e6:.0f} MB')
print(json.dumps({'platform': f'mac-{ARCH}', 'runtime': RUNTIME, 'file': name, 'sha256': h.hexdigest(), 'bytes': os.path.getsize(arc)}))
