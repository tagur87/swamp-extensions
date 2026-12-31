## 2026.12.30.1

**Fixed:** n/a (new extension). Replaces `@rjeschmi/helm-chart`, which wrote
kubeconfig to predictable `/tmp` paths, passed the full environment to helm,
ignored uninstall failures, swallowed status parse errors and allowed a missing
chart version. **Added:** `install`, `uninstall`, `status` and `template`
methods. Release resource per namespace and release name, instance name
`<namespace>_<releaseName>`. Chart repositories are passed with `--repo`; OCI
references are supported. **Upgrade note:** none. New extension.
