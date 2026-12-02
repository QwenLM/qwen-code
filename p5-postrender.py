#!/usr/bin/env python3
import os
import sys

import yaml

documents = list(yaml.safe_load_all(sys.stdin))
matches = [
    doc for doc in documents
    if doc and doc["kind"] == "Deployment" and doc["metadata"]["name"] == "p5"
]
app, = matches
assert app["spec"]["replicas"] == 1
assert app["spec"]["strategy"]["type"] == "Recreate"
pod = app["spec"]["template"]["spec"]
containers = {container["name"]: container for container in pod["containers"]}
assert set(containers) == {"server", "harness", "harness-b"}

def set_env(container, name, value):
    for entry in containers[container]["env"]:
        if entry["name"] == name:
            entry["value"] = value
            return
    containers[container]["env"].append({"name": name, "value": value})

relay = "http://127.0.0.1:8082"
set_env("server", "QWEN_MANAGED_AGENT_SESSION_STORE_BASE_URL", relay)
set_env("server", "MANAGEMENT_ENDPOINTS_WEB_EXPOSURE_INCLUDE", "health,info,metrics")
for name in ("harness", "harness-b"):
    set_env(name, "QWEN_MANAGED_HARNESS_WORK_URL", relay)
    if os.environ["P5_MODE"] == "load":
        set_env(name, "QWEN_HOSTED_HARNESS_MAX_SESSIONS", os.environ["P5_SLOTS"])

pod["containers"].append({
    "name": "lab-relay",
    "image": containers["harness"]["image"],
    "imagePullPolicy": "IfNotPresent",
    "command": ["node", "/fixture/fixture.mjs", "relay"],
    "securityContext": {
        "runAsNonRoot": True,
        "runAsUser": 1000,
        "readOnlyRootFilesystem": True,
        "allowPrivilegeEscalation": False,
        "capabilities": {"drop": ["ALL"]},
    },
    "resources": {"requests": {"cpu": "20m", "memory": "32Mi"}, "limits": {"memory": "256Mi"}},
    "volumeMounts": [{"name": "p5-lab-fixture", "mountPath": "/fixture", "readOnly": True}],
})
pod["volumes"].append({"name": "p5-lab-fixture", "configMap": {"name": "p5-fixture"}})
yaml.safe_dump_all(documents, sys.stdout, explicit_start=True, sort_keys=False)
