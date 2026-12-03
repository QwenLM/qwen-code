#!/usr/bin/env bash
set -euo pipefail

tls_dir="$RUNNER_TEMP/p5-tls"
mkdir -p "$tls_dir"
chmod 700 "$tls_dir"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=P5-Kind-CA \
  -keyout "$tls_dir/ca.key" -out "$tls_dir/ca.crt" 2>/dev/null
for endpoint in p5-internal p5-fixture; do
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$endpoint" \
    -keyout "$tls_dir/$endpoint.key" -out "$tls_dir/$endpoint.csr" 2>/dev/null
  openssl x509 -req -CA "$tls_dir/ca.crt" -CAkey "$tls_dir/ca.key" -CAcreateserial -days 2 \
    -in "$tls_dir/$endpoint.csr" -out "$tls_dir/$endpoint.crt" \
    -extfile <(printf 'subjectAltName=DNS:%s,DNS:%s.p5lab.svc,DNS:%s.p5lab.svc.cluster.local\nextendedKeyUsage=serverAuth\n' "$endpoint" "$endpoint" "$endpoint")
  kubectl -n p5lab create secret generic "$endpoint-tls" \
    --from-file="ca.crt=$tls_dir/ca.crt" --from-file="tls.crt=$tls_dir/$endpoint.crt" \
    --from-file="tls.key=$tls_dir/$endpoint.key"
done
kubectl -n p5lab create configmap p5-fixture --from-file=fixture.mjs=p5-fixture.mjs
cat <<'YAML' | kubectl -n p5lab apply -f -
apiVersion: apps/v1
kind: Deployment
metadata:
  name: p5-fixture
spec:
  replicas: 1
  selector:
    matchLabels: {app: p5-fixture}
  template:
    metadata:
      labels: {app: p5-fixture}
    spec:
      automountServiceAccountToken: false
      containers:
        - name: model
          image: qwen-p5-harness:4886d6c8635
          command: [node, /fixture/fixture.mjs, model]
          readinessProbe:
            httpGet: {path: /ready, port: 9000}
          volumeMounts:
            - {name: source, mountPath: /fixture, readOnly: true}
        - name: relay
          image: qwen-p5-harness:4886d6c8635
          command: [node, /fixture/fixture.mjs, relay]
          env:
            - {name: NODE_EXTRA_CA_CERTS, value: /tls/ca.crt}
          readinessProbe:
            httpGet: {path: /ready, port: 8083}
          volumeMounts:
            - {name: source, mountPath: /fixture, readOnly: true}
            - {name: tls, mountPath: /tls, readOnly: true}
      volumes:
        - name: source
          configMap: {name: p5-fixture}
        - name: tls
          secret: {secretName: p5-fixture-tls}
---
apiVersion: v1
kind: Service
metadata:
  name: p5-fixture
spec:
  selector: {app: p5-fixture}
  ports:
    - {name: model, port: 9000, targetPort: 9000}
    - {name: relay, port: 8082, targetPort: 8082}
YAML
kubectl -n p5lab rollout status deploy/p5-fixture --timeout=100s

helm upgrade --install p5 candidate/deploy/kubernetes/chart --namespace p5lab --wait --timeout 5m \
  --set-string "server.image=qwen-p5-runtime:${CANDIDATE_SHA:0:11}" \
  --set-string "harness.image=qwen-p5-harness:${CANDIDATE_SHA:0:11}" \
  --set-string model.id=p5-fixture --set-string model.baseUrl=http://p5-fixture:9000/v1 \
  --set-string model.apiKey=lab-fixture-key --set-string mysql.image=mysql:8.4.6 \
  --set-string internalTls.existingSecret=p5-internal-tls \
  --set runtime.enabled=true --set-string runtime.nodeName=p5-control-plane \
  --set-string "server.resources.limits.memory=$P5_JAVA_MEMORY"
umask 077
kubectl -n p5lab get secret p5-keys -o jsonpath='{.data.auth-signing-key}' | base64 --decode > "$P5_KEY_FILE"
kubectl -n p5lab get pods -o wide | tee "$P5_RESULT_DIR/plain-chart-ready.txt"
