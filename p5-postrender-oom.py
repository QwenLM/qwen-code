#!/usr/bin/env python3
import os
import subprocess
import sys

rendered = subprocess.check_output([sys.executable, "p5-postrender.py"], input=sys.stdin.buffer.read())
if os.environ["P5_ENABLE_NMT"] != "true":
    sys.stdout.buffer.write(rendered)
    sys.exit()

import yaml

docs = list(yaml.safe_load_all(rendered))
app, = (doc for doc in docs if doc and doc["kind"] == "Deployment" and doc["metadata"]["name"] == "p5")
server, = (c for c in app["spec"]["template"]["spec"]["containers"] if c["name"] == "server")
assert not any(e["name"] == "JAVA_TOOL_OPTIONS" for e in server["env"])
server["env"].append({"name": "JAVA_TOOL_OPTIONS",
                      "value": "-XX:NativeMemoryTracking=summary -XX:+StartAttachListener"})
yaml.safe_dump_all(docs, sys.stdout, explicit_start=True, sort_keys=False)
