{{- define "managed-agent.labels" -}}
app.kubernetes.io/name: qwen-managed-agent
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "managed-agent.secret" -}}
{{- default (printf "%s-keys" .Release.Name) .Values.credentials.existingSecret -}}
{{- end -}}

{{- define "managed-agent.internalTlsSecret" -}}
{{- default (printf "%s-internal-tls" .Release.Name) .Values.internalTls.existingSecret -}}
{{- end -}}

{{- define "managed-agent.internalOrigin" -}}
{{- printf "https://%s-internal:8081" .Release.Name -}}
{{- end -}}
