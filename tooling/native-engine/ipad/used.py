"""What native-engine/engine/ asks of OCP: every name it imports, and every method or value it uses. gen_ocp.py binds these; mac-build/build-ipad.py checks
that the iPad's engine was built with all of them."""
import ast, os
ENG = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'engine')


def asked():
    used = {'IsNull', 'Transformed', 'Location'}; names = {}
    for f in ('kernel_native.py', 'server.py'):
        with open(os.path.join(ENG, f), encoding='utf-8') as h: tree = ast.parse(h.read())
        for n in ast.walk(tree):
            if isinstance(n, ast.Attribute): used.add(n.attr)
            if isinstance(n, ast.ImportFrom) and n.module and n.module.startswith('OCP'):
                for a in n.names: names[a.name] = n.module[4:]
    return used, names


def lines():
    u, n = asked(); return sorted({f'{m}.{k}' for k, m in n.items()} | {f'.{x}' for x in u if x[:1].isupper()})
