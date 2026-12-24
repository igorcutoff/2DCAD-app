# Builds the Mac packages from an official Electron zip, editing inside the zip so the framework's symlinks
# and permissions survive (they would not if it were unpacked on Windows). Also makes a Windows folder to test the wrapper.
#   python build.py <folder with electron-<arch>.zip and version.txt>
import io, json, os, plistlib, shutil, stat, sys, zipfile, datetime
HERE = os.path.dirname(os.path.abspath(__file__)); WORK = sys.argv[1]; APP = os.path.join(HERE, '..', 'app')
VERSION = '0.1.' + datetime.date.today().strftime('%Y%m%d')
SKIP_DIRS = {'__pycache__'}

def payload():
    """(path inside the app folder, bytes) for the wrapper and the program."""
    out = [('main.js', open(os.path.join(HERE, 'main.js'), 'rb').read()), ('package.json', json.dumps({'name': '2dcadcam', 'productName': '2DCADCAM', 'version': VERSION, 'main': 'main.js'}).encode())]
    out.append(('web/index.html', open(os.path.join(APP, 'index.html'), 'rb').read()))
    for top in ['css', 'src', 'vendor', 'samples']:
        for d, subs, files in os.walk(os.path.join(APP, top)):
            subs[:] = [s for s in subs if s not in SKIP_DIRS]
            for f in files:
                full = os.path.join(d, f); out.append(('web/' + os.path.relpath(full, APP).replace(os.sep, '/'), open(full, 'rb').read()))
    return out

def mac(arch, label):
    src = zipfile.ZipFile(os.path.join(WORK, f'electron-darwin-{arch}.zip')); name = os.path.join(HERE, f'2DCADCAM-Mac-{label}.zip'); P = payload(); seen = 0
    with zipfile.ZipFile(name, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for i in src.infolist():
            if not i.filename.startswith('Electron.app/'): continue
            if i.filename.endswith('Contents/Resources/default_app.asar'): continue
            n = zipfile.ZipInfo('2DCADCAM.app/' + i.filename[len('Electron.app/'):], date_time=i.date_time); n.external_attr = i.external_attr; n.create_system = 3; n.compress_type = i.compress_type
            data = src.read(i)
            if n.filename == '2DCADCAM.app/Contents/Info.plist':
                p = plistlib.loads(data); p.update({'CFBundleName': '2DCADCAM', 'CFBundleDisplayName': '2DCADCAM', 'CFBundleIdentifier': 'com.igorcutoff.2dcadcam', 'CFBundleShortVersionString': VERSION, 'CFBundleVersion': VERSION}); data = plistlib.dumps(p); seen += 1
            if stat.S_ISLNK(i.external_attr >> 16): seen += 0
            z.writestr(n, data)
        for rel, data in P:
            n = zipfile.ZipInfo('2DCADCAM.app/Contents/Resources/app/' + rel, date_time=(2026, 11, 7, 12, 0, 0)); n.external_attr = (stat.S_IFREG | 0o644) << 16; n.create_system = 3; n.compress_type = zipfile.ZIP_DEFLATED; z.writestr(n, data)
        n = zipfile.ZipInfo('READ ME FIRST.txt', date_time=(2026, 11, 7, 12, 0, 0)); n.external_attr = (stat.S_IFREG | 0o644) << 16; n.create_system = 3; n.compress_type = zipfile.ZIP_DEFLATED; z.writestr(n, open(os.path.join(HERE, 'READ ME FIRST.txt'), 'rb').read().replace(b'\r\n', b'\n'))
    assert seen == 1; print(name, os.path.getsize(name) // 1048576, 'MB')

def windows():
    out = os.path.join(WORK, 'win'); shutil.rmtree(out, ignore_errors=True); zipfile.ZipFile(os.path.join(WORK, 'electron-win32-x64.zip')).extractall(out)
    for rel, data in payload():
        f = os.path.join(out, 'resources', 'app', *rel.split('/')); os.makedirs(os.path.dirname(f), exist_ok=True); open(f, 'wb').write(data)
    print(out)

mac('arm64', 'Apple-Silicon'); mac('x64', 'Intel'); windows()
