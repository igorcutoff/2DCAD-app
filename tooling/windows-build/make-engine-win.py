# Packs the native engine's runtime for Windows (performance plan 6.1), on the Windows PC, as mac-build/make-engine.py
# does for the Mac: the standalone Python, OpenCascade (OCP), the VTK DLLs OCP loads, and numpy, trimmed to what the
# engine loads. No 2DCAD code: the engine's own two files ship inside the app (build.ps1). The Windows app (Launcher.cs)
# downloads this runtime from the public repo igorcutoff/2DCAD-engine, checks it against the SHA-256 written in
# Launcher.cs, and keeps it in %LOCALAPPDATA%\2DCADCAM\runtime\<folder>.
#
# Run with the development engine's Python:
#   %USERPROFILE%\\2DCADCAM-native\env\Scripts\python.exe windows-build\make-engine-win.py
# It writes %USERPROFILE%\2DCADCAM-native\runtime\win-x64\ (the folder) and ...\runtime\2dcad-runtime-<RUNTIME>-windows-x64.zip
# with its .sha256, checks the folder runs on its own, and copies the .zip and .sha256 to Drive's native-engine/runtime-out/
# for the Mac to upload (Windows never touches GitHub). It prints the line for Launcher.cs.
#
# On Windows the VTK DLLs are in site-packages\vtk.libs (delvewheel names, 191 of them, 265 MB); OCP loads 47. Which ones
# is found by loading OCP and the engine in a child process and listing the DLLs it has loaded.
import ctypes, hashlib, json, os, re, shutil, subprocess, sys, tempfile, zipfile

RUNTIME = 'rt1'  # the same runtime as the Mac files of release rt1 (OCP 8.0.1.1, Python 3.12.16, numpy 2.5.5)
if os.name != 'nt': sys.exit('make-engine-win.py runs on the Windows PC')
HOME = os.environ.get('NATIVE_HOME') or os.path.join(os.path.expanduser('~'), '2DCADCAM-native')
SP = os.path.join(HOME, 'env', 'Lib', 'site-packages')
PYDIR = os.path.join(HOME, 'python')
PYS = [os.path.join(PYDIR, d) for d in sorted(os.listdir(PYDIR)) if re.match(r'cpython-3\.12\.\d+-windows-x86_64-none$', d)] if os.path.isdir(PYDIR) else []
if not PYS or not os.path.isdir(SP): sys.exit(f'No engine to pack in {HOME} (python\\cpython-3.12.*-windows-x86_64-none and env\\Lib\\site-packages)')
PY = os.path.realpath(PYS[-1])
OUTDIR = os.path.join(HOME, 'runtime'); OUT = os.path.join(OUTDIR, 'win-x64'); FOLDER = f'{RUNTIME}-windows-x64'
HERE = os.path.dirname(os.path.abspath(__file__))
ENGINE = os.path.normpath(os.path.join(HERE, '..', 'native-engine', 'engine'))
DRIVE_OUT = os.path.normpath(os.path.join(HERE, '..', 'native-engine', 'runtime-out'))
ENV_PY = os.path.join(HOME, 'env', 'Scripts', 'python.exe')

# 1. Which DLLs the engine loads: OCP, the engine's code and a small solid, then every module of that process.
LIST = r'''
import ctypes, ctypes.wintypes as w, sys
sys.path.insert(0, sys.argv[1])
import kernel_native, OCP, numpy
from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox
assert round(kernel_native.volume_of(BRepPrimAPI_MakeBox(1, 2, 3).Shape()), 6) == 6.0
psapi, k32 = ctypes.WinDLL('psapi'), ctypes.WinDLL('kernel32')
k32.GetCurrentProcess.restype = w.HANDLE  # a 64-bit pseudo-handle: without these types ctypes cuts it to 32 bits (Windows' 6.1 report)
psapi.EnumProcessModulesEx.argtypes = [w.HANDLE, ctypes.c_void_p, w.DWORD, ctypes.POINTER(w.DWORD), w.DWORD]
k32.GetModuleFileNameW.argtypes = [w.HMODULE, w.LPWSTR, w.DWORD]
h = k32.GetCurrentProcess(); mods = (w.HMODULE * 4096)(); need = w.DWORD()
psapi.EnumProcessModulesEx(h, mods, ctypes.sizeof(mods), ctypes.byref(need), 3)
buf = ctypes.create_unicode_buffer(32768)
for m in mods[: need.value // ctypes.sizeof(w.HMODULE)]:
    k32.GetModuleFileNameW(w.HMODULE(m), buf, 32768); print(buf.value)
'''
r = subprocess.run([ENV_PY, '-c', LIST, ENGINE], capture_output=True, text=True)
if r.returncode: sys.exit(f'The development engine did not load:\n{r.stdout}{r.stderr}')
loaded = [os.path.normcase(os.path.realpath(l.strip())) for l in r.stdout.splitlines() if l.strip()]
vtklibs = os.path.normcase(os.path.realpath(os.path.join(SP, 'vtk.libs')))
need_vtk = sorted({os.path.basename(p) for p in loaded if os.path.dirname(p) == vtklibs})
outside = sorted({p for p in loaded if not p.startswith(os.path.normcase(os.path.realpath(HOME))) and not p.startswith(os.path.normcase(os.environ.get('SystemRoot', r'C:\Windows')))})
if not need_vtk: sys.exit('OCP loaded nothing from vtk.libs: has the layout changed? Nothing packed.')

# 2. The runtime folder.
os.makedirs(OUTDIR, exist_ok=True)
tmp = OUT + '.new'
shutil.rmtree(tmp, ignore_errors=True)
skip = {'test', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip', 'site-packages', '__pycache__', 'tcl'}
def ignore(d, names):
    rel = os.path.relpath(d, PY).replace('\\', '/')
    out = [n for n in names if n == '__pycache__']
    if rel in ('.', ): out += [n for n in names if n in ('tcl', 'Scripts')]
    if rel == 'Lib': out += [n for n in names if n in skip]
    if rel == 'DLLs': out += [n for n in names if re.match(r'(_tkinter\.pyd|tcl\d+t\.dll|tk\d+t\.dll)$', n)]
    return out
shutil.copytree(PY, os.path.join(tmp, 'python'), ignore=ignore)
dst = os.path.join(tmp, 'python', 'Lib', 'site-packages'); os.makedirs(dst)
keep = re.compile(r'(OCP|cadquery_ocp\.libs|numpy|numpy\.libs)$|(cadquery_ocp|cadquery_ocp_proxy|numpy|vtk)-[\d.]+\.dist-info$|OCP\..*\.pyd$', re.I)
for n in os.listdir(SP):
    p = os.path.join(SP, n)
    if keep.match(n):
        (shutil.copytree(p, os.path.join(dst, n), ignore=shutil.ignore_patterns('__pycache__')) if os.path.isdir(p) else shutil.copy2(p, dst))
    elif n.endswith('.pth') and re.search(r'OCP|ocp|vtk|delvewheel', open(p, encoding='utf-8', errors='replace').read()):
        shutil.copy2(p, dst)  # a delvewheel path file that tells Python where the DLLs are
os.makedirs(os.path.join(dst, 'vtk.libs'))
for n in os.listdir(os.path.join(SP, 'vtk.libs')):  # the DLLs OCP loads, and the small load-order files delvewheel keeps there
    # need_vtk holds normcase'd (lower-case) names (Windows' 6.1 report)
    if os.path.normcase(n) in need_vtk or not n.lower().endswith('.dll'): shutil.copy2(os.path.join(SP, 'vtk.libs', n), os.path.join(dst, 'vtk.libs', n))
with open(os.path.join(tmp, 'RUNTIME'), 'w') as f: f.write(f'{RUNTIME} windows-x64\n')

# 3. It runs on its own, as the app starts it (-E -s -B, no outside environment), with the engine's code.
py = os.path.join(tmp, 'python', 'python.exe')
env = {'SystemRoot': os.environ.get('SystemRoot', r'C:\Windows'), 'PATH': os.path.join(os.environ.get('SystemRoot', r'C:\Windows'), 'System32'),
       'TEMP': tempfile.gettempdir(), 'TMP': tempfile.gettempdir()}
r = subprocess.run([py, '-E', '-s', '-B', '-c', 'import sys; sys.path.insert(0, sys.argv[1]); import kernel_native, OCP; from OCP.BRepPrimAPI import BRepPrimAPI_MakeBox; '
                    'print(round(kernel_native.volume_of(BRepPrimAPI_MakeBox(1, 2, 3).Shape()), 6))', ENGINE],
                   capture_output=True, text=True, env=env, cwd=tempfile.gettempdir())
if r.stdout.strip() != '6.0': sys.exit(f'The packed runtime did not run on its own (left in {tmp}):\n{r.stdout}{r.stderr}')
shutil.rmtree(OUT, ignore_errors=True); os.rename(tmp, OUT)

# 4. The download: one .zip (Windows unpacks it without extra tools), its top folder the runtime itself.
name = f'2dcad-runtime-{RUNTIME}-windows-x64.zip'; arc = os.path.join(OUTDIR, name)
longest = ''
with zipfile.ZipFile(arc + '.part', 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for a, ds, fs in os.walk(OUT):
        ds.sort()
        for f in sorted(fs):
            p = os.path.join(a, f); rel = FOLDER + '/' + os.path.relpath(p, OUT).replace('\\', '/')
            longest = max(longest, rel, key=len); z.write(p, rel)
os.replace(arc + '.part', arc)
h = hashlib.sha256()
with open(arc, 'rb') as f:
    for b in iter(lambda: f.read(1 << 20), b''): h.update(b)
with open(arc + '.sha256', 'w', newline='\n') as f: f.write(f'{h.hexdigest()}  {name}\n')
size = sum(os.path.getsize(os.path.join(a, f)) for a, _, fs in os.walk(OUT) for f in fs)
os.makedirs(DRIVE_OUT, exist_ok=True)
for p in (arc, arc + '.sha256'): shutil.copy2(p, DRIVE_OUT)
print(f'{OUT}: {len(need_vtk)} VTK DLLs (of {len([n for n in os.listdir(os.path.join(SP, "vtk.libs")) if n.lower().endswith(".dll")])}), {size / 1e6:.0f} MB, checked on its own')
print(f'{arc}: {os.path.getsize(arc) / 1e6:.0f} MB; copied to {DRIVE_OUT}')
print(f'longest path inside: {len(longest)} characters ({longest})')
if outside: print('loaded from outside the engine and Windows (look at these):', *outside, sep='\n  ')
print(json.dumps({'platform': 'windows-x64', 'runtime': RUNTIME, 'file': name, 'sha256': h.hexdigest(), 'bytes': os.path.getsize(arc), 'folder': FOLDER}))
