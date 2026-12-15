{{/* Short chart name. */}}
{{- define "storage.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 40 | trimSuffix "-" -}}
{{- end -}}

{{/*
Base name of every object. Capped at 40 characters: pod names (= node ids, at most 63 characters of
a-z, 0-9, "." and "-") and the "-internal" suffix have to fit after it.
*/}}
{{- define "storage.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 40 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 40 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "storage.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/* Labels common to every object. Call with the root context. */}}
{{- define "storage.labels" -}}
helm.sh/chart: {{ include "storage.chart" . }}
app.kubernetes.io/name: {{ include "storage.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* Selector labels. Call with (dict "ctx" . "component" "storage"). */}}
{{- define "storage.selectorLabels" -}}
app.kubernetes.io/name: {{ include "storage.name" .ctx }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{/* Image reference. Call with (dict "ctx" . "target" "api"). */}}
{{- define "storage.image" -}}
{{- printf "%s/%s/%s:%s" .ctx.Values.image.registry .ctx.Values.image.repositoryPrefix .target (default .ctx.Chart.AppVersion .ctx.Values.image.tag) -}}
{{- end -}}

{{- define "storage.internalServiceName" -}}
{{- printf "%s-internal" (include "storage.fullname" .) -}}
{{- end -}}

{{- define "storage.secretName" -}}
{{- default (include "storage.fullname" .) .Values.secrets.existingSecret -}}
{{- end -}}

{{/* "true" when the nodes replicate, empty otherwise. */}}
{{- define "storage.replicated" -}}
{{- if .Values.replication.enabled -}}true{{- end -}}
{{- end -}}

{{/* Pod label the leader carries (value "leader"); the public Services select on it. */}}
{{- define "storage.roleLabelKey" -}}
storage/role
{{- end -}}

{{/* http or https, by whether the ingress has TLS entries. */}}
{{- define "storage.scheme" -}}
{{- if and .Values.ingress.enabled .Values.ingress.tls -}}https{{- else -}}http{{- end -}}
{{- end -}}

{{- define "storage.cnpgName" -}}
{{- printf "%s-pg" (include "storage.fullname" .) -}}
{{- end -}}

{{- define "storage.postgresHost" -}}
{{- if .Values.cnpg.enabled -}}
{{- printf "%s-rw" (include "storage.cnpgName" .) -}}
{{- else -}}
{{- required "postgres.host is required when cnpg.enabled is false" .Values.postgres.host -}}
{{- end -}}
{{- end -}}

{{- define "storage.s3PublicUrl" -}}
{{- if .Values.s3.publicUrl -}}
{{- .Values.s3.publicUrl -}}
{{- else if and .Values.ingress.enabled .Values.ingress.s3.host -}}
{{- printf "%s://%s" (include "storage.scheme" .) .Values.ingress.s3.host -}}
{{- else -}}
{{- fail "s3.publicUrl is required (or enable the ingress and set ingress.s3.host): it is the base of presigned share links" -}}
{{- end -}}
{{- end -}}

{{- define "storage.apiUrl" -}}
{{- if .Values.web.apiUrl -}}
{{- .Values.web.apiUrl -}}
{{- else if and .Values.ingress.enabled .Values.ingress.api.host -}}
{{- printf "%s://%s" (include "storage.scheme" .) .Values.ingress.api.host -}}
{{- else -}}
{{- fail "web.apiUrl is required (or enable the ingress and set ingress.api.host), or set web.enabled=false" -}}
{{- end -}}
{{- end -}}

{{/* CORS origin, empty when unknown (the application's own default then applies). */}}
{{- define "storage.cors" -}}
{{- if .Values.api.cors -}}
{{- .Values.api.cors -}}
{{- else if and .Values.ingress.enabled .Values.ingress.web.host -}}
{{- printf "%s://%s" (include "storage.scheme" .) .Values.ingress.web.host -}}
{{- end -}}
{{- end -}}

{{/* Fails the render on settings that cannot work. Included once, from the StatefulSet. */}}
{{- define "storage.validate" -}}
{{- if and (gt (int .Values.replicas) 1) (not .Values.replication.enabled) -}}
{{- fail "replicas > 1 requires replication.enabled=true: every pod has its own disk, and without replication the followers would never receive the blobs the leader writes" -}}
{{- end -}}
{{- if and .Values.replication.enabled (lt (int .Values.replication.leaseTtlSeconds) 5) -}}
{{- fail "replication.leaseTtlSeconds must be at least 5" -}}
{{- end -}}
{{- if and .Values.cnpg.enabled .Values.postgres.host -}}
{{- fail "set either cnpg.enabled or postgres.host, not both" -}}
{{- end -}}
{{- if and (not .Values.valkey.enabled) (not .Values.valkey.host) -}}
{{- fail "valkey.host is required when valkey.enabled is false" -}}
{{- end -}}
{{- end -}}

{{/* Pod anti-affinity by hostname; call with the root context. */}}
{{- define "storage.affinity" -}}
{{- if .Values.affinity -}}
{{- toYaml .Values.affinity -}}
{{- else if and (gt (int .Values.replicas) 1) (ne .Values.antiAffinity "none") -}}
podAntiAffinity:
  {{- if eq .Values.antiAffinity "preferred" }}
  preferredDuringSchedulingIgnoredDuringExecution:
    - weight: 100
      podAffinityTerm:
        topologyKey: kubernetes.io/hostname
        labelSelector:
          matchLabels:
            {{- include "storage.selectorLabels" (dict "ctx" . "component" "storage") | nindent 12 }}
  {{- else }}
  requiredDuringSchedulingIgnoredDuringExecution:
    - topologyKey: kubernetes.io/hostname
      labelSelector:
        matchLabels:
          {{- include "storage.selectorLabels" (dict "ctx" . "component" "storage") | nindent 10 }}
  {{- end }}
{{- end -}}
{{- end -}}

{{/*
Env shared by api and s3 that cannot come from the ConfigMap: node identity (downward API) and the
Postgres password of a CloudNativePG cluster. POD_NAME has to come before the entries that expand
it - Kubernetes only substitutes $(VAR) for variables defined earlier in the list. These entries
win over envFrom, so POSTGRES_PASSWORD from the CNPG secret overrides one from the chart's Secret.
*/}}
{{- define "storage.nodeEnv" -}}
- name: POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: POD_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
- name: STORAGE_NODE_ID
  value: $(POD_NAME)
{{- if .Values.replication.enabled }}
- name: REPLICATION_INTERNAL_URL
  value: {{ printf "http://$(POD_NAME).%s.$(POD_NAMESPACE).svc.%s:%v" (include "storage.internalServiceName" .) .Values.clusterDomain .Values.replication.port | quote }}
{{- end }}
{{- if .Values.cnpg.enabled }}
- name: POSTGRES_PASSWORD
  valueFrom:
    secretKeyRef:
      name: {{ printf "%s-app" (include "storage.cnpgName" .) }}
      key: password
{{- end }}
{{- end -}}
