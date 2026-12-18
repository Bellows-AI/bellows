{{/*
The release-scoped name every object in the chart shares, so `helm uninstall` takes the whole
stack and nothing else's. Deterministic per release, so the dashboard and the driver can agree on
the service name and the PVC name without sharing values. Truncated to 52, not 63: the longest
suffix appended to it on a DNS-label-bound object is `-collector` (a Service name), and a
truncation applied before the suffix would let a long release name render an invalid one.
*/}}
{{- define "factory.fullname" -}}
{{- default (printf "%s-factory" .Release.Name) .Values.fullnameOverride | trunc 52 | trimSuffix "-" -}}
{{- end -}}

{{/*
The ops collector's object name. The fullname is cut to 49 first so the `-ops-collector` suffix
(14) keeps the Service name inside the 63-character DNS label.
*/}}
{{- define "factory.opsCollectorName" -}}
{{- printf "%s-ops-collector" (include "factory.fullname" . | trunc 49 | trimSuffix "-") -}}
{{- end -}}

{{/*
The board's and driver's OTEL env, emitted only when the ops collector is on: the standard
OTEL_* names the SDKs read, and the pod identity as resource attributes. $(VAR) resolves only
against variables declared earlier in the list, so POD_NAME and POD_NAMESPACE come first. No
headers: the collector is in-cluster and its ingress policy is the access control.
Usage: include "factory.otelEnv" . | nindent N
*/}}
{{- define "factory.otelEnv" -}}
{{- if .Values.observability.enabled -}}
- name: POD_NAME
  valueFrom:
      fieldRef:
          fieldPath: metadata.name
- name: POD_NAMESPACE
  valueFrom:
      fieldRef:
          fieldPath: metadata.namespace
- name: OTEL_EXPORTER_OTLP_ENDPOINT
  value: {{ printf "http://%s:4318" (include "factory.opsCollectorName" .) | quote }}
- name: OTEL_EXPORTER_OTLP_PROTOCOL
  value: http/protobuf
- name: OTEL_RESOURCE_ATTRIBUTES
  value: k8s.pod.name=$(POD_NAME),k8s.namespace.name=$(POD_NAMESPACE),service.instance.id=$(POD_NAME)
{{- end -}}
{{- end -}}

{{/*
What a selector matches on: name and instance only. Selectors are immutable, so nothing that can
change between chart versions (the chart version, the app version) may ever appear in one — each
template appends its own `app.kubernetes.io/component` line.
*/}}
{{- define "factory.selectorLabels" -}}
app.kubernetes.io/name: factory
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "factory.labels" -}}
{{ include "factory.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" }}
{{- end -}}

{{/*
A repository under the release's registry prefix: global.imageRegistry composed in front of the
bare name, or the name verbatim when no registry is set (the kind story, where images are
side-loaded). This is the one place the registry decision is made, so it cannot be half-applied —
the executor images are plain strings the driver receives, not pod-spec fields a template could
forget. Usage: include "factory.imageReference" (list $ .Values.driver.executorImages.claudeCode)
*/}}
{{- define "factory.imageReference" -}}
{{- $root := index . 0 -}}
{{- $repository := index . 1 -}}
{{- if $root.Values.global.imageRegistry -}}
{{- printf "%s/%s" $root.Values.global.imageRegistry $repository -}}
{{- else -}}
{{- $repository -}}
{{- end -}}
{{- end -}}

{{/*
An image reference from `{repository, tag, digest}`, the repository under the registry prefix
(factory.imageReference) and the tag defaulting to the chart's appVersion — so a chart version
names the exact build it deploys, and an upgrade to a new build changes the pod spec and rolls the
pods. A `digest` is appended after the tag (`repo:tag@sha256:…`), and it is what the node resolves.
Usage: include "factory.image" (list $ .Values.dashboard.image)
*/}}
{{- define "factory.image" -}}
{{- $root := index . 0 -}}
{{- $image := index . 1 -}}
{{- $ref := printf "%s:%s" (include "factory.imageReference" (list $root $image.repository)) (default $root.Chart.AppVersion $image.tag) -}}
{{- if $image.digest }}{{ printf "%s@%s" $ref $image.digest }}{{ else }}{{ $ref }}{{ end -}}
{{- end -}}

{{/*
The name of the Secret holding the dashboard's credentials — created by this chart unless
`secret.existingSecret` names one the operator manages instead.
*/}}
{{- define "factory.secretName" -}}
{{- default (printf "%s-dashboard" (include "factory.fullname" .)) .Values.secret.existingSecret -}}
{{- end -}}

{{/*
The Secret holding the secret store's keys. Its own object, not a key of the dashboard Secret, so
that exactly one container references it (templates/deployment.yaml) and a test can say so by name.
*/}}
{{- define "factory.secretStoreSecretName" -}}
{{- default (printf "%s-secret-store" (include "factory.fullname" .)) .Values.secretStore.existingSecret -}}
{{- end -}}

{{/*
The name of the Secret the kubernetes executor reads runner credentials from, by RUNNER_ENV name.
The VALUES never travel — the pod spec carries `valueFrom.secretKeyRef`, which keeps the credential
out of every `kubectl get pods -o yaml` — so only this name is wired through.
*/}}
{{- define "factory.runnerSecretName" -}}
{{- default (printf "%s-runner-credentials" (include "factory.fullname" .)) .Values.runner.credentialsExistingSecret -}}
{{- end -}}

{{/* The gateway's platform model credentials Secret: its own, never the runner's. */}}
{{- define "factory.gatewayCredentialsSecretName" -}}
{{- default (printf "%s-gateway-credentials" (include "factory.fullname" .)) .Values.gateway.credentialsExistingSecret -}}
{{- end -}}

{{/* Whether the driver is handed a runner credentials Secret at all. */}}
{{- define "factory.runnerSecretEnabled" -}}
{{- if or .Values.runner.credentialsExistingSecret (and .Values.secret.create (trim .Values.runner.env)) }}true{{ end -}}
{{- end -}}

{{/*
The runner classes (runner.classes), whole, as the one JSON the driver reads (RUNNER_CLASSES) and
validates at boot.
*/}}
{{- define "factory.runnerClasses" -}}
{{- toJson .Values.runner.classes -}}
{{- end -}}

{{/*
Each runner class's RuntimeClass by name, '' for none: the CEL map the admission policy pins a pod's
RuntimeClass against, keyed by the pod template's `factory.runner-class` label.
*/}}
{{- define "factory.runnerRuntimeClasses" -}}
{{- $runtimeClasses := dict }}
{{- range $name, $class := .Values.runner.classes }}
{{- $_ := set $runtimeClasses $name (dig "runtimeClassName" "" ($class | default dict)) }}
{{- end }}
{{- toJson $runtimeClasses -}}
{{- end -}}

{{/*
The runner classes whose groups get a Docker daemon (runner.classes.<name>.docker), as a JSON list:
the CEL list admission allows the `dockerd` sidecar's capabilities in, and what decides whether the
driver is handed the daemon image (RUNNER_DOCKER_IMAGE).
*/}}
{{- define "factory.runnerDockerClasses" -}}
{{- $docker := list }}
{{- range $name, $class := .Values.runner.classes }}
{{- if dig "docker" false ($class | default dict) }}
{{- $docker = append $docker $name }}
{{- end }}
{{- end }}
{{- toJson $docker -}}
{{- end -}}

{{/*
The RuntimeClass names the driver reads at boot, sorted and once each, as a JSON list: the docker
classes' and every sandbox pool's (isolation.sandboxPools), the names the driver's one ClusterRole
may `get` (driver-runtimeclass-rbac.yaml) to check each one's handler is Kata. Empty without a
docker class or a sandbox pool.
*/}}
{{- define "factory.driverRuntimeClassReads" -}}
{{- $names := list }}
{{- range $name, $class := .Values.runner.classes }}
{{- if dig "docker" false ($class | default dict) }}
{{- $names = append $names (dig "runtimeClassName" "" $class) }}
{{- end }}
{{- end }}
{{- range .Values.isolation.sandboxPools }}
{{- $names = concat $names .runtimeClassNames }}
{{- end }}
{{- toJson ($names | uniq | sortAlpha) -}}
{{- end -}}

{{/*
A rolling restart whenever the chart-created Secret changes: env read by secretKeyRef is resolved
once, at container start, so without this a rotated credential waits for the next unrelated roll.
*/}}
{{/*
The driver's own Secret: `credential` (its `drv_` credential, mounted as a file the driver re-reads for every
call). Never the dashboard's Secret: the dashboard holds only the
credential's SHA-256 (`factory.driverCredentialSha256`), and no other pod references this one.
*/}}
{{- define "factory.driverSecretName" -}}
{{- default (printf "%s-driver" (include "factory.fullname" .)) .Values.driver.credential.existingSecret -}}
{{- end -}}

{{/*
The SHA-256 the dashboard records as a pool credential at boot (DRIVER_CREDENTIAL_SHA256): computed from a
chart-held `driver.credential.value`, or `driver.credential.sha256` beside an existing Secret; empty records none.
*/}}
{{- define "factory.driverCredentialSha256" -}}
{{- if .Values.driver.credential.value -}}
{{- sha256sum .Values.driver.credential.value -}}
{{- else -}}
{{- .Values.driver.credential.sha256 | lower -}}
{{- end -}}
{{- end -}}

{{- define "factory.secretChecksum" -}}
checksum/secret: {{ include (print .Template.BasePath "/secret.yaml") . | sha256sum }}
{{- end -}}

{{/*
The scheduling and pull knobs every pod in the chart shares. The same `imagePullSecrets` are
forwarded to the runner pods the driver specs (RUNNER_IMAGE_PULL_SECRETS).
*/}}
{{- define "factory.podScheduling" -}}
{{- with .Values.imagePullSecrets }}
imagePullSecrets:
{{- range . }}
    - name: {{ . | quote }}
{{- end }}
{{- end }}
{{- with .Values.nodeSelector }}
nodeSelector:
    {{- toYaml . | nindent 4 }}
{{- end }}
{{- with .Values.tolerations }}
tolerations:
    {{- toYaml . | nindent 4 }}
{{- end }}
{{- with .Values.affinity }}
affinity:
    {{- toYaml . | nindent 4 }}
{{- end }}
{{- end -}}

{{/*
Every container in the chart runs unprivileged on a read-only root: the writable paths are the
an emptyDir at /tmp (the task volumes are the driver's, not this chart's).
*/}}
{{- define "factory.containerSecurityContext" -}}
securityContext:
    allowPrivilegeEscalation: false
    readOnlyRootFilesystem: true
    capabilities:
        drop: ['ALL']
{{- end -}}

{{/* The secret store environment of a container that holds it (docs/secrets.md).
Usage: include "factory.secretStoreEnv" . | nindent 22 */}}
{{- define "factory.secretStoreEnv" -}}
# The secret store (docs/secrets.md): this container only, none optional — a
# dashboard that cannot decrypt must not come up. The backend, the active key id
# and the provider settings are not secret. Required on `dashboard.offline` too.
# The data keys exist in database mode alone; an external backend has none.
- name: SECRETS_BACKEND
  value: {{ .Values.secretStore.backend | quote }}
{{- if eq .Values.secretStore.backend "database" }}
- name: SECRETS_DATA_KEYS
  valueFrom:
      secretKeyRef:
          name: {{ include "factory.secretStoreSecretName" . }}
          key: data-keys
- name: SECRETS_ACTIVE_KEY_ID
  value: {{ .Values.secretStore.activeKeyId | quote }}
{{- end }}
- name: SECRETS_OPERATION_KEY
  valueFrom:
      secretKeyRef:
          name: {{ include "factory.secretStoreSecretName" . }}
          key: operation-key
- name: SECRETS_FINGERPRINT_KEY
  valueFrom:
      secretKeyRef:
          name: {{ include "factory.secretStoreSecretName" . }}
          key: fingerprint-key
{{- if eq .Values.secretStore.backend "aws" }}
- name: SECRETS_AWS_REGION
  value: {{ .Values.secretStore.aws.region | quote }}
- name: SECRETS_AWS_PREFIX
  value: {{ .Values.secretStore.aws.prefix | quote }}
{{- end }}
{{- if eq .Values.secretStore.backend "vault" }}
- name: SECRETS_VAULT_ADDR
  value: {{ .Values.secretStore.vault.addr | quote }}
- name: SECRETS_VAULT_MOUNT
  value: {{ .Values.secretStore.vault.mount | quote }}
- name: SECRETS_VAULT_PREFIX
  value: {{ .Values.secretStore.vault.prefix | quote }}
- name: SECRETS_VAULT_AUTH
  value: kubernetes
- name: SECRETS_VAULT_ROLE
  value: {{ .Values.secretStore.vault.role | quote }}
- name: SECRETS_VAULT_TOKEN_FILE
  value: /var/run/secrets/vault/token
{{- end }}
{{- if eq .Values.secretStore.backend "gcp" }}
- name: SECRETS_GCP_PROJECT
  value: {{ .Values.secretStore.gcp.project | quote }}
{{- with .Values.secretStore.gcp.prefix }}
- name: SECRETS_GCP_PREFIX
  value: {{ . | quote }}
{{- end }}
{{- with .Values.secretStore.gcp.location }}
- name: SECRETS_GCP_LOCATION
  value: {{ . | quote }}
{{- end }}
{{- with .Values.secretStore.gcp.kmsKey }}
- name: SECRETS_GCP_KMS_KEY
  value: {{ . | quote }}
{{- end }}
{{- end }}
{{- end -}}

{{/* The Vault login token mount of a container that holds the secret store.
Usage: include "factory.secretStoreVolumeMounts" . | nindent 22 */}}
{{- define "factory.secretStoreVolumeMounts" -}}
{{- if eq .Values.secretStore.backend "vault" }}
# The Vault login token: this container only, never `wait-for-database`.
- name: vault-token
  mountPath: /var/run/secrets/vault
  readOnly: true
{{- end }}
{{- end -}}

{{/* The Vault login token volume of a pod that holds the secret store.
Usage: include "factory.secretStoreVolumes" . | nindent 16 */}}
{{- define "factory.secretStoreVolumes" -}}
{{- if eq .Values.secretStore.backend "vault" }}
# A service-account token minted for Vault alone (audience secretStore.vault.audience), rotated by
# the kubelet; the server re-reads it on every login. Mode 0444: the container runs as uid 1000
# and this pod sets no group ownership, so the default root-only mode would leave it unreadable.
- name: vault-token
  projected:
      defaultMode: 292
      sources:
          - serviceAccountToken:
                audience: {{ .Values.secretStore.vault.audience | quote }}
                expirationSeconds: 3600
                path: token
{{- end }}
{{- end -}}

{{/* The outbound OAuth client settings the dashboard and the gateway both read (docs/connections.md). Usage: include "factory.integrationsEnv" . | nindent 22 */}}
{{- define "factory.integrationsEnv" -}}
# Jira Cloud OAuth (docs/connections.md); both empty, Jira is unconfigured.
- name: ATLASSIAN_CLIENT_ID
  value: {{ .Values.integrations.jira.clientId | quote }}
- name: ATLASSIAN_CLIENT_SECRET
  valueFrom:
      secretKeyRef:
          name: {{ include "factory.secretName" . }}
          key: atlassian-client-secret
          optional: true
# Linear OAuth (docs/connections.md); both empty, Linear is unconfigured.
- name: LINEAR_CLIENT_ID
  value: {{ .Values.integrations.linear.clientId | quote }}
- name: LINEAR_CLIENT_SECRET
  valueFrom:
      secretKeyRef:
          name: {{ include "factory.secretName" . }}
          key: linear-client-secret
          optional: true
{{- end }}

{{/* The GitHub App settings of a container that mints or reads with the App.
Usage: include "factory.githubAppEnv" . | nindent 22 */}}
{{- define "factory.githubAppEnv" -}}
- name: GITHUB_APP_ID
  value: {{ .Values.github.appId | quote }}
- name: GITHUB_APP_PRIVATE_KEY
  valueFrom:
      secretKeyRef:
          name: {{ include "factory.secretName" . }}
          key: github-app-private-key
          optional: true
{{- end -}}
