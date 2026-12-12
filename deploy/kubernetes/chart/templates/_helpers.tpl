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
