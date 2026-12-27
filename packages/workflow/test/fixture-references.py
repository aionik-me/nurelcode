"""What each Python runner named on the command line refers to, read from its syntax without running
it (test/fixture-imports.js checks the results). Prints one JSON line per runner: the paths it builds
from its own location (__file__, as Path(__file__).with_name("x"), Path(__file__).parent / "x" or
os.path.join(os.path.dirname(__file__), "x")), the files (or package folders) of the modules it imports
from beside it, and the modules it imports that are neither in Python's standard library nor beside it.
test/affected.js follows the paths and modules as the runner's edges."""
import ast
import importlib.util
import json
import os
import sys


def built(node, file):
    # The path an expression builds from the runner's own location, or None.
    if isinstance(node, ast.Name) and node.id == "__file__":
        return file
    if isinstance(node, ast.Attribute) and node.attr == "parent":
        base = built(node.value, file)
        return base and os.path.dirname(base)
    if isinstance(node, ast.Subscript) and isinstance(node.value, ast.Attribute) and node.value.attr == "parents" and isinstance(node.slice, ast.Constant):
        base = built(node.value.value, file)
        for _ in range(node.slice.value + 1 if base else 0):
            base = os.path.dirname(base)
        return base
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Div) and isinstance(node.right, ast.Constant) and isinstance(node.right.value, str):
        base = built(node.left, file)
        return base and os.path.join(base, node.right.value)
    if not isinstance(node, ast.Call):
        return None
    name = ast.unparse(node.func)
    texts = [argument.value for argument in node.args[1:] if isinstance(argument, ast.Constant) and isinstance(argument.value, str)]
    if name in ["Path", "pathlib.Path", "os.path.dirname", "os.path.abspath", "os.path.realpath"] and len(node.args) == 1:
        base = built(node.args[0], file)
        return base and (os.path.dirname(base) if name == "os.path.dirname" else base)
    if name == "os.path.join" and node.args and len(texts) == len(node.args) - 1:
        base = built(node.args[0], file)
        return base and os.path.join(base, *texts)
    if isinstance(node.func, ast.Attribute) and node.func.attr in ["resolve", "absolute"] and not node.args:
        return built(node.func.value, file)
    if isinstance(node.func, ast.Attribute) and node.func.attr == "with_name" and len(node.args) == 1 and isinstance(node.args[0], ast.Constant):
        base = built(node.func.value, file)
        return base and os.path.join(os.path.dirname(base), node.args[0].value)
    return None


def standard(module):
    names = getattr(sys, "stdlib_module_names", None)
    return module in sys.builtin_module_names or (module in names if names is not None else importlib.util.find_spec(module) is not None)


for file in sys.argv[1:]:
    file = os.path.abspath(file)
    with open(file, encoding="utf8") as source:
        tree = ast.parse(source.read(), file)
    found = {node: path for node in ast.walk(tree) if (path := built(node, file))}
    # A path built inside a longer one (Path(__file__).parent in Path(__file__).parent / "x") is a step toward it, not a reference.
    steps = {child for node in found for child in ast.walk(node) if child is not node}
    paths = sorted({path for node, path in found.items() if node not in steps})
    modules = {alias.name.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names}
    modules |= {node.module.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.ImportFrom) and node.level == 0 and node.module}
    beside = lambda module: next((name for name in [os.path.join(os.path.dirname(file), f"{module}.py"), os.path.join(os.path.dirname(file), module)]
        if os.path.isfile(name) or os.path.isfile(os.path.join(name, "__init__.py"))), None)
    print(json.dumps({"file": file, "paths": paths, "modules": sorted(filter(None, map(beside, modules))),
        "imports": sorted(module for module in modules if not standard(module) and not beside(module))}))
