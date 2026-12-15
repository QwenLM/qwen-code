{{- define "managed-agent.labels" -}}
app.kubernetes.io/name: qwen-managed-agent
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "managed-agent.secret" -}}
{{- default (printf "%s-keys" .Release.Name) .Values.credentials.existingSecret -}}
{{- end -}}

{{- define "managed-agent.internalTlsEnabled" -}}
{{- if not (kindIs "bool" .Values.internalTls.enabled) -}}
{{- fail "Set internalTls.enabled to a boolean (true or false)." -}}
{{- end -}}
{{- if not .Values.internalTls.enabled -}}
{{- if .Values.runtime.enabled -}}
{{- fail "runtime.enabled requires internalTls.enabled=true (Managed Runtime Broker requires HTTPS outside loopback)." -}}
{{- end -}}
{{- if .Values.internalTls.existingSecret -}}
{{- fail "internalTls.existingSecret cannot be set when internalTls.enabled is false." -}}
{{- end -}}
{{- else -}}
true
{{- end -}}
{{- end -}}

{{- define "managed-agent.internalTlsSecret" -}}
{{- default (printf "%s-internal-tls" .Release.Name) .Values.internalTls.existingSecret -}}
{{- end -}}

{{- define "managed-agent.internalOrigin" -}}
{{- $scheme := ternary "https" "http" (not (empty (include "managed-agent.internalTlsEnabled" .))) -}}
{{- printf "%s://%s-internal:8081" $scheme .Release.Name -}}
{{- end -}}

{{- define "managed-agent.eventTransportEnabled" -}}
{{- $eventTransport := default (dict) .Values.eventTransport -}}
{{- if not (kindIs "bool" $eventTransport.enabled) -}}
{{- fail "Set eventTransport.enabled to a boolean (true or false)." -}}
{{- end -}}
{{- $secretName := default "" $eventTransport.existingSecret | toString | trim -}}
{{- if not $eventTransport.enabled -}}
{{- if $secretName -}}
{{- fail "eventTransport.existingSecret cannot be set when eventTransport.enabled is false." -}}
{{- end -}}
{{- else -}}
{{- if not (kindIs "bool" $eventTransport.sslEnabled) -}}
{{- fail "Set eventTransport.sslEnabled to a boolean (true or false)." -}}
{{- end -}}
{{- range $field := list "endpoints" "topic" "capabilityProbeGroup" "wakeBootstrapLiteTopic" "wakeBootstrapGroup" "ownerGroup" "ownerReconcileInterval" -}}
{{- if empty (default "" (get $eventTransport $field) | toString | trim) -}}
{{- fail (printf "Set eventTransport.%s when eventTransport.enabled is true." $field) -}}
{{- end -}}
{{- end -}}
{{- $rawWakeShards := $eventTransport.wakeBootstrapShards -}}
{{- if not (or (kindIs "int" $rawWakeShards) (kindIs "int64" $rawWakeShards) (kindIs "float64" $rawWakeShards) (eq (typeOf $rawWakeShards) "json.Number")) -}}
{{- fail "Set eventTransport.wakeBootstrapShards to an integer between 1 and 256." -}}
{{- end -}}
{{- $wakeShards := int $rawWakeShards -}}
{{- if or (ne (float64 $wakeShards) (float64 $rawWakeShards)) (lt $wakeShards 1) (gt $wakeShards 256) -}}
{{- fail "Set eventTransport.wakeBootstrapShards to an integer between 1 and 256." -}}
{{- end -}}
{{- $wakeBase := default "" $eventTransport.wakeBootstrapLiteTopic | toString | trim -}}
{{- $longestWakeTopic := ternary $wakeBase (printf "%s-%d" $wakeBase (sub $wakeShards 1)) (eq $wakeShards 1) -}}
{{- if gt (len $longestWakeTopic) 64 -}}
{{- fail (printf "Derived wake-bootstrap LiteTopic %s exceeds the 64-character limit; shorten eventTransport.wakeBootstrapLiteTopic or reduce eventTransport.wakeBootstrapShards." $longestWakeTopic) -}}
{{- end -}}
{{- $rawRetryCap := $eventTransport.producerRetryBufferCapacity -}}
{{- if not (or (kindIs "int" $rawRetryCap) (kindIs "int64" $rawRetryCap) (kindIs "float64" $rawRetryCap) (eq (typeOf $rawRetryCap) "json.Number")) -}}
{{- fail "Set eventTransport.producerRetryBufferCapacity to an integer between 0 and 65536." -}}
{{- end -}}
{{- $retryCap := int $rawRetryCap -}}
{{- if or (ne (float64 $retryCap) (float64 $rawRetryCap)) (lt $retryCap 0) (gt $retryCap 65536) -}}
{{- fail "Set eventTransport.producerRetryBufferCapacity to an integer between 0 and 65536." -}}
{{- end -}}
{{- if $secretName -}}
{{- $existing := lookup "v1" "Secret" .Release.Namespace $secretName -}}
{{- if $existing -}}
{{- $existingData := default (dict) $existing.data -}}
{{- range $key := list "access-key" "secret-key" -}}
{{- $_ := required (printf "Existing EventTransport Secret %s is missing %s" $secretName $key) (get $existingData $key) -}}
{{- end -}}
{{- end -}}
{{- end -}}
true
{{- end -}}
{{- end -}}
