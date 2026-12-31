# @tagur/helm

Helm release management for [swamp](https://github.com/swamp-club/swamp).

Runs `helm` for install, uninstall, status and template. It is a replacement for
the community `@rjeschmi/helm-chart`.

## Methods

| Method      | helm command              | Cluster | Stores          |
| ----------- | ------------------------- | ------- | --------------- |
| `install`   | `upgrade --install`       | yes     | `release`       |
| `uninstall` | `uninstall`               | yes     | `release`       |
| `status`    | `status -o json`          | yes     | `release`       |
| `template`  | `template` (renders only) | no      | `manifest` file |

- **Global argument `kubeconfig`** (sensitive): kubeconfig file content. Needed
  by `install`, `uninstall` and `status`. Not used by `template`.
- **Charts** come from `repoUrl` (passed as `--repo`) or an `oci://` reference.
  A `repo/` prefix on the chart name is dropped when `repoUrl` is set, so
  `cilium/cilium` plus `repoUrl` installs chart `cilium`.
- **Chart `version` is required** and must be an exact version.
- **Spawns `helm`.** Every argument is validated before it reaches the process.
  Names and versions cannot start with `-`, so they cannot act as flags.
- **Values** go in `valuesYaml`, written to a private file. They are not passed
  as `--set` flags, so they never appear in the process list. `valuesYaml` is a
  sensitive argument: pass secret values as `${{ vault.get(<vault>, <key>) }}`.
- **Uninstall** treats a missing release as done (`status: absent`). Any other
  failure fails the method.
- **Errors** redact every string credential in the kubeconfig (found by parsing
  its YAML). Helm output is dropped from errors whenever `valuesYaml` is set,
  because a single value echoed by helm cannot be redacted reliably. Errors then
  show the exit code only.
- **Credentials in `repoUrl` are rejected.** Proxy URLs with credentials are
  redacted from errors.
- **Process timeout** of 15 minutes bounds each helm call. `timeout` covers only
  Kubernetes waits. A killed swamp process can leave the temp dir behind.
- **Release checks**: install fails unless helm reports status `deployed` and a
  chart. Status and install fail when the release name or namespace differs from
  the request.
- **Release resource** instance name is `<namespace>_<releaseName>`. Fields:
  `releaseName`, `namespace`, `chart`, `version`, `appVersion`, `revision`,
  `status`.
- **Template output** is stored as a file. It can contain secrets that the chart
  renders, so treat it as sensitive.

## Quick Start

```bash
swamp extension pull @tagur/helm
swamp behavior create @tagur/helm cilium \
  --global-arg 'kubeconfig=${{ vault.get(cluster, kubeconfig) }}'

swamp behavior run cilium install \
  --input releaseName=cilium --input chart=cilium \
  --input repoUrl=https://helm.cilium.io/ --input version=1.20.6 \
  --input namespace=kube-system

swamp behavior run cilium status --input releaseName=cilium --input namespace=kube-system
swamp behavior run cilium template --input releaseName=app --input chart=app \
  --input repoUrl=https://charts.example.com/ --input version=0.1.0
swamp behavior run cilium uninstall --input releaseName=cilium --input namespace=kube-system
```

## Requirements

- `helm` on `PATH`. Flags were checked against `helm <command> --help` for helm
  v4.3.2. On a live cluster only the missing-release path of `uninstall` and
  `status` has run; `install` has not.
- Egress to the chart repository or OCI registry. `HTTPS_PROXY`, `HTTP_PROXY`,
  `NO_PROXY`, `SSL_CERT_FILE` and `SSL_CERT_DIR` are passed through when set.

## Development

```bash
deno task check
deno task lint
deno task fmt:check
deno task test
```

The tests replace helm with a scripted runner. They use no binary and no
cluster.
