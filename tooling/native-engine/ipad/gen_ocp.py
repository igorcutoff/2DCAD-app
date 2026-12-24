"""Makes ocp_mini.cpp: the part of OCP (OpenCascade for Python) that native-engine/engine/ uses, so the same engine code runs inside the iPad app
(performance plan I.5). Run on the Mac with the native engine's own Python, whose full OCP describes every call:

    ~/2DCADCAM-native/env/bin/python native-engine/ipad/gen_ocp.py OUT.cpp -- clang++ ... (the compile command, without the file)

Each binding is one line with a few ways to write it (a handle given as a handle or as the object, ...); the compiler is asked, and a line that
does not compile goes to its next way, or is left out and named at the end. Classes the engine meets only as results come along by themselves."""
import importlib, os, re, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = sys.argv[1]; CC = sys.argv[3:]
sys.path.insert(0, HERE); from used import asked; used, names = asked()
HAND = {'Array1_gp_Pnt', 'HArray1_gp_Pnt', 'List_TopoDS_Shape', 'IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher', 'NCollection_BaseMap', 'NCollection_BaseList', 'StlAPI_Writer', 'Standard_Failure', 'Message_ProgressRange', 'BinTools', 'Standard_Transient', 'Standard_Type', 'Message', 'Message_Printer', 'Message_Messenger'}
CPP = {'Array1_gp_Pnt': 'NCollection_Array1<gp_Pnt>', 'HArray1_gp_Pnt': 'NCollection_HArray1<gp_Pnt>', 'List_TopoDS_Shape': 'NCollection_List<TopoDS_Shape>', 'IndexedMap_TopoDS_Shape_TopTools_ShapeMapHasher': 'NCollection_IndexedMap<TopoDS_Shape, TopTools_ShapeMapHasher>'}
from OCP.Standard import Standard_Transient
classes = {}; enums = {}; values = {}; order = []

def find(path):  # 'OCP.OCP.gp.gp_Pnt' -> the class
    p = path.split('.')
    return getattr(importlib.import_module('OCP.' + p[2]), p[3], None) if len(p) == 4 else None  # not one inside another class (gp_Dir.D)

def split(s):
    out = []; d = 0; cur = ''
    for ch in s:
        if ch in '([<{': d += 1
        if ch in ')]>}': d -= 1
        if ch == ',' and d == 0: out.append(cur.strip()); cur = ''
        else: cur += ch
    return out + [cur.strip()] if cur.strip() else out

def sigs(c, k):
    out = []
    for l in (getattr(c, k).__doc__ or '').split('\n'):
        m = re.match(r'^\s*(?:\d+\. )?' + re.escape(k) + r'\((.*)\) -> (.+)$', l)
        if not m or '*args' in l: continue
        a = []
        for x in split(m.group(1)):
            n, _, t = x.partition(':'); t, eq, _ = t.partition(' = '); a.append((n.strip(), t.strip(), bool(eq)))
        if a and a[0][0] == 'self': a = a[1:]
        out.append((a, m.group(2).strip()))
    return out

def visit(o):
    if o is None or not isinstance(o, type) or not o.__module__.startswith('OCP') or o.__name__ in classes or o.__name__ in enums: return
    if o.__module__.endswith('.collections') and o.__name__ not in HAND: return  # the engine meets only the lists written by hand
    if hasattr(o, '__members__'): enums[o.__name__] = o; return
    classes[o.__name__] = o
    for b in o.__bases__: visit(b)
    order.append(o)
    if o.__name__ in HAND: return
    for k in list(o.__dict__):
        if k in used or k == '__init__':
            for a, r in sigs(o, k):
                for t in [r] + [t for _, t, _ in a]:
                    for q in re.findall(r'OCP\.OCP\.[\w.]+', t): visit(find(q))
for n, m in sorted(names.items()):
    try: o = getattr(importlib.import_module('OCP.' + m), n)
    except AttributeError: continue
    if isinstance(o, type): visit(o)
    elif hasattr(type(o), '__members__'): visit(type(o)); values[n] = type(o)

cname = lambda n: CPP.get(n, n)
transient = lambda o: isinstance(o, type) and not hasattr(o, '__members__') and issubclass(o, Standard_Transient)

def arg(i, t):
    """declaration, ways to pass it"""
    b = {'float': 'double', 'int': 'int', 'bool': 'bool', 'str': 'const char*'}.get(t)
    if b: return f'{b} a{i}', [f'a{i}']
    if t == 'io.BytesIO': return f'py::object a{i}', [f'STREAM{i}']
    m = re.match(r'^OCP\.OCP\.([\w.]+)$', t); o = find(t) if m else None
    if o is None or not (o.__name__ in classes or o.__name__ in enums): return None
    n = cname(o.__name__)
    if hasattr(o, '__members__'): return f'{n} a{i}', [f'a{i}']
    if transient(o): return f'opencascade::handle<{n}> a{i}', [f'a{i}', f'*a{i}']
    return f'{n}& a{i}', [f'a{i}']

def variants(c, k, a, r):
    """the C++ ways to write one overload"""
    C = cname(c.__name__); D = [arg(i, t) for i, (_, t, _) in enumerate(a)]
    if any(d is None for d in D): return []
    decl = ', '.join(d[0] for d in D); passes = [[]]
    for d in D: passes = [p + [w] for p in passes for w in d[1]][:8]
    st = k.endswith('_s'); name = k[:-2] if st else k; ways = []
    for p in passes:
        pre = ''; q = list(p); post = ''
        for i, w in enumerate(p):
            if w.startswith('STREAM'):
                out = 'Write' in name
                pre += f'std::ostringstream s{i}; ' if out else f'std::istringstream s{i}(std::string(py::bytes(a{i}.attr("read")()))); '; q[i] = f's{i}'
                if out: post = f'a{i}.attr("write")(py::bytes(s{i}.str())); '
        if k == '__init__': ways.append(f'.def(py::init([]({decl}) {{ return new {C}({", ".join(q)}); }}))'); continue
        obj = f'{C}::' if st else 'self.'; d = decl if st else f'{C}& self' + (', ' + decl if decl else ''); df = 'def_static' if st else 'def'
        tup = re.match(r'^tuple\[((?:float|int)(?:, (?:float|int))*)\]$', r)
        if tup:
            T = [{'float': 'double', 'int': 'int'}[x] for x in tup.group(1).split(', ')]; n = len(T); o = [f'o{i}' for i in range(n)]
            for at in ([len(q)] if len(q) < 2 else [len(q), len(q) - 1]): ways.append(f'.{df}("{k}", []({d}) {{ {pre}{" ".join(f"{y} {x} = 0;" for x, y in zip(o, T))} {obj}{name}({", ".join(q[:at] + o + q[at:])}); return py::make_tuple({", ".join(o)}); }})')
            continue
        call = f'{obj}{name}({", ".join(q)})'
        if r == 'None' or post: ways.append(f'.{df}("{k}", []({d}) {{ {pre}' + (f'auto r = {call}; {post}return r; }})' if r != 'None' else f'{call}; {post}}})'))
        else:
            ways.append(f'.{df}("{k}", []({d}) {{ {pre}return {call}; }})')
            if not pre: ways.append(f'.{df}("{k}", []({d}) -> decltype(auto) {{ return {call}; }}, py::return_value_policy::reference{"" if st else "_internal"})')
    return [re.sub(r'(\[\]\([^{]*?\{ )', r'\1CATCH ', w, count=1) for w in ways]  # a crash in the call is a failed call

lines = []  # [ways, current, text for the report] or plain strings
def emit(s): lines.append(s)
heads = sorted({n for n in list(classes) + list(enums) if n not in CPP and not n.startswith('NCollection')} | {n for n, o in list(classes.items()) if n not in CPP})
inc = '\n'.join(f'#if __has_include(<{h}.hxx>)\n#include <{h}.hxx>\n#endif' for h in heads)
emit(open(os.path.join(HERE, 'ocp_head.inc')).read().replace('//INCLUDES//', inc))
mods = sorted({o.__module__.split('.')[-1] for o in list(classes.values()) + list(enums.values())} | set(names.values()))
emit('static void enums(std::map<std::string, py::module_>& M) {')
for n, o in sorted(enums.items()):
    if '.' in o.__qualname__: continue
    emit(f'  {{ py::enum_<{n}> e(M["{o.__module__.split(".")[-1]}"], "{n}", py::arithmetic());')
    for v in o.__members__: emit([[f'  e.value("{v}", {v});', f'  e.value("{v}", {n}::{v});'], 0, f'{n}.{v}'])
    emit('  e.export_values(); }')
emit('}')
hand = {n for n in HAND}; parts = 0
for o in order:
    n = o.__name__; mod = o.__module__.split('.')[-1]
    if n in hand or n.startswith('NCollection'): continue
    bases = [b.__name__ for b in o.__bases__ if b.__module__.startswith('OCP') and not b.__name__.startswith('NCollection')]
    hold = f', opencascade::handle<{cname(n)}>' if transient(o) else ''
    emit(f'static void c_{parts}(std::map<std::string, py::module_>& M) {{ py::class_<{cname(n)}{hold}{"".join(", " + cname(b) for b in bases)}>(M["{mod}"], "{n}")'); parts += 1
    for k in o.__dict__:
        if k not in used and k != '__init__': continue
        if k in ('__iter__',): continue
        # the strictest form first: pybind11 takes True for a whole number and a whole number for a float, and uses the first form that fits
        forms = [(a[:len(a) - cut], r) for a, r in sigs(o, k) for cut in range(sum(1 for x in a if x[2]) + 1)]
        forms.sort(key=lambda q: [{'bool': 0, 'int': 1, 'float': 2}.get(t, 0) for _, t, _ in q[0]]); seen = set()
        for b, r in forms:
                w = variants(o, k, b, r)
                if w and w[0] not in seen: seen.add(w[0]); lines.append([[('  ' + x) for x in w], 0, f'{n}.{k}({", ".join(t.split(".")[-1] for _, t, _ in b)})'])
    emit('  ; }')
emit('static void classes(std::map<std::string, py::module_>& M) { ' + ' '.join(f'c_{i}(M);' for i in range(parts)) + ' }')
emit('static const char* MODS[] = {' + ', '.join(f'"{m}"' for m in mods) + '};')
emit(open(os.path.join(HERE, 'ocp_tail.inc')).read())

lost = []
def write():
    at = {}; n = 1; out = []
    for i, l in enumerate(lines):
        s = l if isinstance(l, str) else ('' if l[1] >= len(l[0]) else l[0][l[1]])
        at[n] = i; out.append(s); n += s.count('\n') + 1
    open(OUT, 'w').write('\n'.join(out) + '\n'); return at
for turn in range(40):
    at = write(); r = subprocess.run([*CC, '-fsyntax-only', '-ferror-limit=0', '-w', OUT], capture_output=True, text=True)
    bad = {int(m.group(1)) for m in re.finditer(re.escape(OUT) + r':(\d+):\d+: (?:fatal )?error', r.stderr)} | {int(m.group(1)) for m in re.finditer(re.escape(OUT) + r':(\d+):\d+: note: in instantiation', r.stderr)} if r.returncode else set()
    print('turn', turn, 'errors on', len(bad), 'lines', flush=True)
    if not r.returncode: break
    moved = 0
    for b in bad:
        i = at.get(b)
        if i is None or isinstance(lines[i], str): continue
        lines[i][1] += 1; moved += 1
        if lines[i][1] >= len(lines[i][0]): lost.append(lines[i][2])
    if not moved: print(r.stderr[:6000]); sys.exit(1)
print('left out:', len(lost)); print('\n'.join('  ' + x for x in lost)); print(sum(1 for l in lines if not isinstance(l, str) and l[1] < len(l[0])), 'calls bound,', parts, 'classes')
