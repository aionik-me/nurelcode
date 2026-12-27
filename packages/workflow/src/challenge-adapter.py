# NurelCode's built-in challenge adapter for Python subjects (src/challenge-run.js): run under the
# task's frozen interpreter prefix, it imports path#export from the unchanged checkout, calls it once
# per case the parent wrote, in the parent's order, and appends one answer line per case id to the
# parent's answers file, canonical as the JavaScript adapter writes them (src/challenge-adapter.js):
# integers and integral floats as exact decimal strings ({"$int": "..."}). An answer past the byte
# ceiling is reported by its size, never written. Nothing this process prints is evidence.
# argv: module file, export name, cases file, answers file, answer byte ceiling, run nonce.
import asyncio
import importlib
import importlib.util
import inspect
import json
import math
import os
import sys


def main():
    file, name, cases, answers, limit, nonce = sys.argv[1:7]
    # The subject's checkout and folder, never NurelCode's own source folder, resolve its imports.
    sys.path[0:1] = [os.getcwd(), os.path.dirname(file)]
    subject = getattr(load(file), name, None)
    if not callable(subject):
        sys.stderr.write(f"{file} exports no function named {name}\n")
        sys.exit(3)
    out = os.open(answers, os.O_WRONLY | os.O_APPEND | os.O_CREAT)
    with open(cases, encoding="utf-8") as lines:
        for line in lines:
            if not line.strip():
                continue
            item = json.loads(line)
            answer = call(subject, [decode(value) for value in item["args"]])
            text = json.dumps({"nonce": nonce, "id": item["id"], **answer}, separators=(",", ":"), ensure_ascii=False)
            size = len(text.encode("utf-8"))
            line_out = json.dumps({"nonce": nonce, "id": item["id"], "oversized": size}) if size > int(limit) else text
            os.write(out, (line_out + "\n").encode("utf-8"))
    os.close(out)


# The module by its dotted name from the checkout root, so its package imports work; a path that is
# no dotted name loads from the file.
def load(file):
    relative = os.path.relpath(file, os.getcwd())[:-3].split(os.sep)
    if all(part.isidentifier() for part in relative):
        return importlib.import_module(".".join(relative))
    spec = importlib.util.spec_from_file_location("challenge_subject", file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def call(subject, args):
    try:
        value = subject(*args)
        if inspect.iscoroutine(value):
            value = asyncio.run(value)
    except Exception as error:
        return {"error": f"{type(error).__name__}: {error}"[:500]}
    try:
        return {"value": encode(value, 0)}
    except Exception as error:
        return {"error": f"the answer cannot be compared: {error}"[:500]}


def decode(value):
    if isinstance(value, list):
        return [decode(item) for item in value]
    if not isinstance(value, dict):
        return value
    if isinstance(value.get("$int"), str):
        return int(value["$int"])
    if isinstance(value.get("$float"), str):
        return float(value["$float"].replace("Infinity", "inf"))
    if value.get("$undefined") is True:
        return None
    return {key: decode(item) for key, item in value.items()}


def encode(value, depth):
    if depth > 64:
        raise ValueError("the answer is nested too deeply")
    if value is None or isinstance(value, (str, bool)):
        return value
    if isinstance(value, int):
        return {"$int": str(value)}
    if isinstance(value, float):
        if math.isnan(value):
            return {"$float": "NaN"}
        if math.isinf(value):
            return {"$float": "Infinity" if value > 0 else "-Infinity"}
        return {"$int": str(int(value))} if value.is_integer() else value
    if isinstance(value, (list, tuple)):
        return [encode(item, depth + 1) for item in value]
    if isinstance(value, (set, frozenset)):
        return {"$set": sorted((encode(item, depth + 1) for item in value), key=lambda item: json.dumps(item, separators=(",", ":"), ensure_ascii=False))}
    if isinstance(value, dict):
        if all(isinstance(key, str) for key in value):
            return {key: encode(item, depth + 1) for key, item in value.items()}
        return {"$map": [[encode(key, depth + 1), encode(item, depth + 1)] for key, item in value.items()]}
    raise TypeError(f"a {type(value).__name__} has no comparable value")


main()
