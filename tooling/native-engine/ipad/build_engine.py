"""Builds the iPad app's own native engine (performance plan I.5) into ~/2DCADCAM-iPad/Engine/ (or Engine-sim/ with --sim), where mac-build/build-ipad.py's
project picks it up. Only needed again when the engine asks for more of OpenCascade, or with a new OpenCascade, Python or NumPy; changes to
native-engine/engine/*.py alone go into the app without it.

    python3 native-engine/ipad/build_engine.py [--sim] [--keep-binding]
    python3 native-engine/ipad/build_engine.py --mac      only the small OCP, for this Mac's Python, into ~/2DCADCAM-tools/ipad-engine/mac/: with PYTHONPATH
                                                          set to it, app/tests' native suites run on it (do this first: they show anything missing)

Uses ~/2DCADCAM-tools/ipad-engine: x/ (Python for iOS and pybind11, NumPy for iOS), occt-ios/ (OpenCascade built for the iPad), occt-mac/ (its headers, for
the binding's check) and the native engine's own Python with the full OCP (~/2DCADCAM-native), which describes the calls."""
import os, re, shutil, subprocess, sys
H = os.path.expanduser('~'); T = f'{H}/2DCADCAM-tools/ipad-engine'; HERE = os.path.dirname(os.path.abspath(__file__)); SIM = '--sim' in sys.argv
PY = f'{T}/x/Python-3.13-iOS-support.b20/Python.xcframework'; SLICE = f'{PY}/' + ('ios-arm64_x86_64-simulator' if SIM else 'ios-arm64'); LIBS = f'{T}/occt-' + ('sim' if SIM else 'ios') + '/lib'
NUMPY = f'{T}/x/numpy-' + ('iphonesimulator' if SIM else 'iphoneos'); OUT = f'{H}/2DCADCAM-iPad/Engine' + ('-sim' if SIM else ''); W = f'{T}/w' + ('-sim' if SIM else ''); os.makedirs(W, exist_ok=True); FW = f'{OUT}/Frameworks'
SDK = subprocess.run(['xcrun', '--sdk', 'iphonesimulator' if SIM else 'iphoneos', '--show-sdk-path'], capture_output=True, text=True, check=True).stdout.strip()
TARGET = 'arm64-apple-ios17.0' + ('-simulator' if SIM else ''); PB = f'{T}/x/pybind11-3.1.0-py3-none-any/pybind11/include'
CC = ['xcrun', 'clang++', '-std=c++17', '-DOCC_CONVERT_SIGNALS', '-O2', '-DNDEBUG', '-fvisibility=hidden', '-w', '-target', TARGET, '-isysroot', SDK, f'-I{T}/occt-mac/include/opencascade', f'-I{PB}', f'-I{SLICE}/Python.framework/Headers']
MAC = '--mac' in sys.argv
if MAC:
    inc = subprocess.run([f'{H}/2DCADCAM-native/env/bin/python', '-c', "import sysconfig; print(sysconfig.get_paths()['include'])"], capture_output=True, text=True, check=True).stdout.strip()
    CC = ['clang++', '-std=c++17', '-DOCC_CONVERT_SIGNALS', '-O2', '-fvisibility=hidden', '-w', '-arch', 'arm64', f'-I{T}/occt-mac/include/opencascade', f'-I{PB}', f'-I{inc}']
run = lambda *a: subprocess.run(a, check=True)
if '--keep-binding' not in sys.argv or not os.path.exists(f'{T}/ocp_mini.cpp'):
    run(f'{H}/2DCADCAM-native/env/bin/python', f'{HERE}/gen_ocp.py', f'{T}/ocp_mini.cpp', '--', *CC)
if MAC:
    os.makedirs(f'{T}/mac', exist_ok=True); L = f'{T}/occt-mac/lib'
    run(*CC, '-bundle', '-undefined', 'dynamic_lookup', f'{T}/ocp_mini.cpp', *[f'{L}/{f}' for f in sorted(os.listdir(L)) if f.endswith('.a')], '-framework', 'CoreFoundation', '-framework', 'AppKit', '-framework', 'IOKit', '-o', f'{T}/mac/OCP.so'); print(f'built {T}/mac/OCP.so'); sys.exit()
jobs = [subprocess.Popen([*CC, '-c', s, '-o', f'{W}/{o}']) for s, o in ((f'{T}/ocp_mini.cpp', 'ocp.o'), (f'{HERE}/engine.cpp', 'engine.o'))]
if any(j.wait() for j in jobs): sys.exit('did not compile')
# made new beside the old one, which is only replaced once everything is there
NEW = W + '/Engine'
if os.path.exists(NEW): shutil.rmtree(NEW)
FW = f'{NEW}/Frameworks'; HOME = f'{NEW}/python'; os.makedirs(FW); os.makedirs(f'{HOME}/lib')

def plist(d, name, exe):
    open(f'{d}/Info.plist', 'w').write(f'''<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleDevelopmentRegion</key><string>en</string><key>CFBundleExecutable</key><string>{exe}</string><key>CFBundleIdentifier</key><string>com.igorcutoff.twodcadcam.{re.sub('[^A-Za-z0-9.]', '-', name)}</string><key>CFBundleInfoDictionaryVersion</key><string>6.0</string><key>CFBundleName</key><string>{exe}</string><key>CFBundlePackageType</key><string>FMWK</string><key>CFBundleShortVersionString</key><string>1.0</string><key>CFBundleVersion</key><string>1</string><key>CFBundleSupportedPlatforms</key><array><string>iPhone{'Simulator' if SIM else 'OS'}</string></array><key>MinimumOSVersion</key><string>17.0</string></dict></plist>
''')
E = f'{FW}/Engine.framework'; os.makedirs(E); plist(E, 'Engine', 'Engine')
libs = [f'{LIBS}/{f}' for f in sorted(os.listdir(LIBS)) if f.endswith('.a')]
run('xcrun', 'clang++', '-target', TARGET, '-isysroot', SDK, '-dynamiclib', '-Wl,-dead_strip', '-install_name', '@rpath/Engine.framework/Engine', '-Wl,-rpath,@loader_path/..', f'{W}/engine.o', f'{W}/ocp.o', *libs, f'-F{SLICE}', '-framework', 'Python', '-framework', 'CoreFoundation', '-framework', 'UIKit', '-o', f'{E}/Engine')
run('xcrun', 'strip', '-x', f'{E}/Engine')
shutil.copytree(f'{SLICE}/Python.framework', f'{FW}/Python.framework', ignore=shutil.ignore_patterns('Headers', 'Modules'))
# Python's own library and NumPy without what the engine never uses (tests, windows, other languages' headers)
skip = shutil.ignore_patterns('test', 'tests', 'idlelib', 'tkinter', 'turtledemo', 'ensurepip', 'lib2to3', 'venv', 'pydoc_data', 'curses', 'dbm', 'sqlite3', 'wsgiref', '__pycache__', 'lib-dynload', 'site-packages', 'config-3.13*', '*.dylib', '*.pyi', '*.pxd', '*.h', '*.a', 'f2py', '_pyinstaller', '*.so')
L = f'{HOME}/lib/python3.13'; shutil.copytree(f'{PY}/lib/python3.13', L, ignore=skip); os.makedirs(f'{L}/lib-dynload'); shutil.copytree(f'{NUMPY}/numpy', f'{HOME}/site-packages/numpy', ignore=skip)
A = f'{SLICE}/lib-arm64/python3.13'
for f in os.listdir(A):
    if f.endswith('.py'): shutil.copy(f'{A}/{f}', L)
def ext(so, rel):  # a compiled module as the framework iPadOS wants, and the .fwork note Python looks for in its place
    full = rel.split('.')[0].replace('/', '.'); d = f'{FW}/{full}.framework'; os.makedirs(d); shutil.copy(so, f'{d}/{full}'); plist(d, full, full)
    base = 'lib/python3.13/lib-dynload/' if '/' not in rel else 'site-packages/'; at = f'python/{base}{rel[:-3]}.fwork'
    os.makedirs(os.path.dirname(f'{NEW}/{at}'), exist_ok=True); open(f'{NEW}/{at}', 'w').write(f'Frameworks/{full}.framework/{full}\n'); open(f'{d}/{full}.origin', 'w').write(at + '\n')
never = re.compile(r'^(_test|_xx|xx|_ctypes_test|_curses|_dbm|_gdbm|_sqlite3|_ssl|_hashlib|readline|_tkinter|_remote_debugging|_interp|_lsprof)')
for f in sorted(os.listdir(f'{A}/lib-dynload')):
    if f.endswith('.so') and not never.match(f): ext(f'{A}/lib-dynload/{f}', f)
for d, _, fs in os.walk(f'{NUMPY}/numpy'):
    for f in fs:
        r = os.path.relpath(f'{d}/{f}', NUMPY)
        if f.endswith('.so') and 'tests' not in f and '_umath_tests' not in f and '_rational' not in f and '_simd' not in f: ext(f'{d}/{f}', r)
sys.path.insert(0, HERE); from used import lines; open(f'{NEW}/asked.txt', 'w').write('\n'.join(lines()) + '\n')
lic = f'{NEW}/licences'; os.makedirs(lic); X = f'{T}/x/OCCT-8.0.1/OCCT-8.0.1'
for a, b in ((f'{X}/LICENSE_LGPL_21.txt', 'OpenCascade LGPL 2.1.txt'), (f'{X}/OCCT_LGPL_EXCEPTION.txt', 'OpenCascade exception.txt'), (f'{PY}/lib/python3.13/LICENSE.txt', 'Python.txt')): shutil.copy(a, f'{lic}/{b}')
for d, _, fs in os.walk(f'{NUMPY}/numpy-2.5.2.post1.dist-info'):
    for f in fs:
        if 'LICENSE' in f.upper(): shutil.copy(f'{d}/{f}', f'{lic}/NumPy {os.path.basename(d)} {f}')
os.makedirs(os.path.dirname(OUT), exist_ok=True)
if os.path.exists(OUT): shutil.rmtree(OUT)
shutil.move(NEW, OUT)
print('built', OUT, subprocess.run(['du', '-sh', OUT, f'{OUT}/Frameworks/Engine.framework'], capture_output=True, text=True).stdout)
