// deno-lint-ignore-file no-import-prefix
/**
 * Helm release management for swamp: install, uninstall, status and template.
 *
 * Each helm call runs with a cleared environment. HOME and the HELM_*_HOME
 * directories point at a private 0700 temp dir that is removed when the call
 * ends, so kubeconfig and values never sit at predictable paths and helm never
 * writes to the user's state. Charts come from `--repo <url>` or an OCI
 * reference; no `helm repo add` runs.
 *
 * @module
 */
import { z } from "npm:zod@4.6.5";
import { parse as parseYaml } from "npm:yaml@2.8.4";

/** Exit code and captured output of one helm call. */
export type HelmResult = { code: number; stdout: string; stderr: string };
type Env = Record<string, string>;
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null;
const msg = (
  e: unknown,
): string => (e instanceof Error ? e.message : String(e));

// WHY: helm --timeout bounds only Kubernetes waits. A hung exec plugin or
// registry needs a bound on the whole process.
const PROCESS_TIMEOUT_MS = 15 * 60_000;

/** Replaceable so tests can script helm output without a binary. */
export const runner: {
  run: (args: string[], env: Env) => Promise<HelmResult>;
} = {
  run: async (args, env) => {
    // WHY: helm has no swamp primitive. Args come only from zod-validated
    // inputs and the child gets a cleared environment.
    // swamp-quality-ignore deno-command
    const out = await new Deno.Command("helm", {
      args,
      env,
      clearEnv: true,
      stdout: "piped",
      stderr: "piped",
      signal: AbortSignal.timeout(PROCESS_TIMEOUT_MS),
    }).output();
    const dec = new TextDecoder();
    return {
      code: out.code,
      stdout: dec.decode(out.stdout),
      stderr: dec.decode(out.stderr),
    };
  },
};

// WHY: helm needs proxy and CA settings to reach private chart repos; nothing
// else from the parent environment is passed.
const PASS_ENV = [
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

// WHY: helm reports a missing release on uninstall as one whole line. Matching
// only that line keeps a real failure that mentions a release from counting as done.
const notFound = (releaseName: string) =>
  new RegExp(
    `^(Error: )?uninstall: Release not loaded: ${releaseName}: release: not found$`,
    "m",
  );

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const GlobalArgsSchema = z.object({
  kubeconfig: z.string().meta({ sensitive: true }).optional().describe(
    "Kubeconfig file content. Required by install, uninstall and status. Not used by template.",
  ),
});

const Name = z.string().max(53).regex(
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/,
  "DNS label",
);
const Namespace = z.string().max(63).regex(
  /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/,
  "DNS label",
);
// WHY: a leading "-" would be read by helm as a flag.
const Ref = z.string().regex(/^[^-\s]\S*$/, "no leading '-' or whitespace");
// WHY: helm echoes the repo URL in errors, so credentials in it would leak.
const RepoUrl = z.string().regex(
  /^https?:\/\/(?![^/\s]*@)\S+$/,
  "http(s) URL without credentials",
);
const Duration = z.string().regex(/^\d+(ms|s|m|h)$/, "e.g. 90s, 5m").default(
  "5m",
);

const ReleaseSchema = z.object({
  releaseName: Name,
  namespace: Namespace,
  status: z.string(),
  chart: z.string().optional(),
  version: z.string().optional(),
  appVersion: z.string().optional(),
  revision: z.number().int().optional(),
});

/** Shape of `helm <verb> -o json` release output; anything else fails. */
const HelmRelease = z.object({
  name: z.string().min(1),
  namespace: z.string().min(1),
  version: z.number().int().min(1),
  info: z.object({ status: z.string().min(1) }),
  // WHY: optional because `helm status` strips the chart from its JSON.
  chart: z.object({
    metadata: z.object({
      name: z.string(),
      version: z.string(),
      appVersion: z.string().nullish(),
    }),
  }).optional(),
}).passthrough();

const InstallArgs = z.object({
  releaseName: Name,
  chart: Ref.describe("Chart name, oci:// reference or local path"),
  repoUrl: RepoUrl.optional().describe(
    "Chart repository URL (passed as --repo)",
  ),
  version: Ref.describe("Exact chart version; required"),
  namespace: Namespace.default("default"),
  createNamespace: z.boolean().default(false),
  valuesYaml: z.string().meta({ sensitive: true }).optional().describe(
    "Values as YAML; written to a private file. Helm output is hidden from errors when set",
  ),
  wait: z.boolean().default(true),
  timeout: Duration,
});

const UninstallArgs = z.object({
  releaseName: Name,
  namespace: Namespace.default("default"),
});

const StatusArgs = UninstallArgs;

const TemplateArgs = z.object({
  releaseName: Name,
  chart: Ref.describe("Chart name, oci:// reference or local path"),
  repoUrl: RepoUrl.optional(),
  version: Ref.describe("Exact chart version; required"),
  namespace: Namespace.default("default"),
  valuesYaml: z.string().meta({ sensitive: true }).optional(),
});

type Ctx = {
  globalArgs: z.infer<typeof GlobalArgsSchema>;
  logger: { info: (msg: string, props?: Record<string, unknown>) => void };
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<{ name: string }>;
  createFileWriter?: (
    spec: string,
    name: string,
  ) => { writeText(text: string): Promise<{ name: string }> };
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CHART_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Chart argument for helm. A `repo/` prefix is dropped when `--repo` names the
 * source, so `cilium/cilium` plus a repo URL resolves to `cilium`.
 */
export function chartArg(chart: string, repoUrl?: string): string {
  const local = chart.startsWith(".") || chart.startsWith("/");
  if (chart.startsWith("oci://") || local) {
    if (repoUrl) {
      throw new Error("repoUrl does not apply to oci:// or local charts");
    }
    return chart;
  }
  if (!repoUrl) throw new Error("repoUrl is required for a chart name");
  const name = chart.slice(chart.lastIndexOf("/") + 1);
  // WHY: checked after the prefix strip, so "x/--flag" or "x/.." cannot reach helm.
  if (!CHART_NAME.test(name)) throw new Error(`invalid chart name: ${name}`);
  return name;
}

function leaves(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) { for (const x of v) leaves(x, out); }
  else if (isObj(v)) { for (const x of Object.values(v)) leaves(x, out); }
  return out;
}

/**
 * Secrets in a kubeconfig: every string under users[].user, plus each
 * cluster's proxy-url. Parsing the YAML covers JSON, flow and block styles.
 */
export function kubeSecrets(kube: string): string[] {
  let doc: unknown;
  try {
    doc = parseYaml(kube);
  } catch {
    throw new Error("kubeconfig is not valid YAML");
  }
  const users: unknown[] = isObj(doc) && Array.isArray(doc.users)
    ? doc.users
    : [];
  const clusters: unknown[] = isObj(doc) && Array.isArray(doc.clusters)
    ? doc.clusters
    : [];
  const found = [
    ...users.flatMap((u) => (isObj(u) ? leaves(u.user) : [])),
    ...clusters.flatMap((c) => {
      const url = isObj(c) && isObj(c.cluster) ? c.cluster["proxy-url"] : null;
      return typeof url === "string" ? [url] : [];
    }),
  ];
  return found.filter((s) => s.length > 0);
}

/** Replaces each non-empty secret in text with [redacted]. */
export function redact(text: string, secrets: string[]): string {
  return secrets.reduce(
    (t, s) => (s ? t.split(s).join("[redacted]") : t),
    text,
  );
}

// WHY: helm echoes proxy URLs in errors; credentials in one are a secret.
function proxySecrets(): string[] {
  return PASS_ENV.filter((k) => k.endsWith("PROXY"))
    .map((k) => Deno.env.get(k) ?? "")
    .filter((v) => v.includes("@"));
}

function kubeOf(kubeconfig: string | undefined): string {
  if (!kubeconfig) {
    throw new Error("kubeconfig global argument is required for this method");
  }
  return kubeconfig;
}

// WHY: "_" cannot occur in a DNS label, so distinct namespace and release
// pairs cannot share an instance name.
function instance(namespace: string, releaseName: string): string {
  return `${namespace}_${releaseName}`;
}

async function removeDir(dir: string): Promise<string | undefined> {
  try {
    await Deno.remove(dir, { recursive: true });
    return undefined;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    return msg(e);
  }
}

async function withWorkdir<T>(
  fn: (dir: string, env: Env) => Promise<T>,
): Promise<T> {
  const dir = await Deno.makeTempDir({ prefix: "swamp-helm-" });
  let result: T;
  try {
    await Deno.chmod(dir, 0o700);
    const env: Env = {
      PATH: Deno.env.get("PATH") ?? "",
      HOME: dir,
      HELM_CACHE_HOME: `${dir}/cache`,
      HELM_CONFIG_HOME: `${dir}/config`,
      HELM_DATA_HOME: `${dir}/data`,
    };
    for (const k of PASS_ENV) {
      const v = Deno.env.get(k);
      if (v) env[k] = v;
    }
    result = await fn(dir, env);
  } catch (err) {
    // WHY: the call's own error is what the caller needs; a failed cleanup is appended to it.
    const rm = await removeDir(dir);
    if (rm) {
      throw new Error(
        `${msg(err)}; temp dir ${dir} not removed, secrets may remain: ${rm}`,
        { cause: err },
      );
    }
    throw err;
  }
  // WHY: a failed cleanup after success must surface; secrets remain on disk.
  const rm = await removeDir(dir);
  if (rm) {
    throw new Error(
      `temp dir ${dir} not removed, secrets may remain: ${rm}`,
    );
  }
  return result;
}

async function writePrivate(
  dir: string,
  name: string,
  text: string,
): Promise<string> {
  const path = `${dir}/${name}`;
  await Deno.writeTextFile(path, text, { mode: 0o600, createNew: true });
  return path;
}

function helmError(
  verb: string,
  r: HelmResult,
  secrets: string[],
  hideDetail = false,
): Error {
  // WHY: a single value echoed by helm or the API server cannot be redacted
  // reliably, so its output is dropped whenever valuesYaml is set.
  const detail = hideDetail
    ? "output hidden because valuesYaml is set"
    : (r.stderr || r.stdout).trim();
  return new Error(
    redact(
      `helm ${verb} failed (exit ${r.code}): ${detail}`,
      [...secrets, ...proxySecrets()],
    ),
  );
}

async function call(
  args: string[],
  env: Env,
  secrets: string[],
  hideDetail = false,
): Promise<string> {
  const r = await runner.run(args, env);
  if (r.code !== 0) throw helmError(args[0], r, secrets, hideDetail);
  return r.stdout;
}

/** Parses helm release JSON. Any mismatch fails; the output is never echoed. */
function parseRelease(
  text: string,
  want: { releaseName: string; namespace: string },
) {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error("helm returned invalid release JSON");
  }
  const parsed = HelmRelease.safeParse(json);
  if (!parsed.success) {
    throw new Error(
      `helm release JSON missing fields: ${
        parsed.error.issues.map((i) => i.path.join(".")).join(", ")
      }`,
    );
  }
  if (
    parsed.data.name !== want.releaseName ||
    parsed.data.namespace !== want.namespace
  ) {
    throw new Error("helm returned a different release than requested");
  }
  return parsed.data;
}

function releaseData(r: ReturnType<typeof parseRelease>) {
  return {
    releaseName: r.name,
    namespace: r.namespace,
    ...(r.chart && {
      chart: r.chart.metadata.name,
      version: r.chart.metadata.version,
      appVersion: r.chart.metadata.appVersion ?? "",
    }),
    revision: r.version,
    status: r.info.status,
  };
}

function repoFlags(repoUrl?: string): string[] {
  return repoUrl ? ["--repo", repoUrl] : [];
}

function valueFlags(valuesFile?: string): string[] {
  return valuesFile ? ["--values", valuesFile] : [];
}

// ---------------------------------------------------------------------------
// Model
// ---------------------------------------------------------------------------

/** The @tagur/helm model: install, uninstall, status and template. */
export const model = {
  type: "@tagur/helm",
  version: "2026.12.30.1",
  globalArguments: GlobalArgsSchema,
  resources: {
    release: {
      description:
        "Helm release state, instance name <namespace>_<releaseName>",
      schema: ReleaseSchema,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  files: {
    manifest: {
      description: "Rendered chart manifest from the latest template call",
      contentType: "text/plain",
      lifetime: "7d" as const,
      garbageCollection: 3,
      display: false,
    },
  },
  methods: {
    install: {
      description:
        "helm upgrade --install from a chart repo or OCI reference, then store the release",
      arguments: InstallArgs,
      execute: async (args: z.infer<typeof InstallArgs>, ctx: Ctx) => {
        ctx.logger.info("Installing {release} in {namespace}", {
          release: args.releaseName,
          namespace: args.namespace,
        });
        const kube = kubeOf(ctx.globalArgs.kubeconfig);
        const chart = chartArg(args.chart, args.repoUrl);
        const secrets = [kube, ...kubeSecrets(kube)];
        return await withWorkdir(async (dir, env) => {
          const kubePath = await writePrivate(dir, "kubeconfig", kube);
          const valuesPath = args.valuesYaml === undefined
            ? undefined
            : await writePrivate(dir, "values.yaml", args.valuesYaml);
          const out = await call(
            [
              "upgrade",
              "--install",
              args.releaseName,
              chart,
              ...repoFlags(args.repoUrl),
              "--version",
              args.version,
              "--namespace",
              args.namespace,
              ...(args.createNamespace ? ["--create-namespace"] : []),
              ...valueFlags(valuesPath),
              ...(args.wait ? ["--wait"] : []),
              "--timeout",
              args.timeout,
              "--kubeconfig",
              kubePath,
              "-o",
              "json",
            ],
            env,
            secrets,
            args.valuesYaml !== undefined,
          );
          const r = parseRelease(out, {
            releaseName: args.releaseName,
            namespace: args.namespace,
          });
          if (!r.chart || r.info.status !== "deployed") {
            throw new Error(
              `helm install returned status ${r.info.status}, expected deployed, with chart ${
                r.chart ? "present" : "missing"
              }`,
            );
          }
          ctx.logger.info("Installed revision {revision}", {
            revision: r.version,
          });
          const handle = await ctx.writeResource(
            "release",
            instance(args.namespace, args.releaseName),
            releaseData(r),
          );
          return { dataHandles: [handle] };
        });
      },
    },
    uninstall: {
      description:
        "helm uninstall. A missing release counts as done (status absent); other failures fail",
      arguments: UninstallArgs,
      execute: async (args: z.infer<typeof UninstallArgs>, ctx: Ctx) => {
        ctx.logger.info("Uninstalling {release} in {namespace}", {
          release: args.releaseName,
          namespace: args.namespace,
        });
        const kube = kubeOf(ctx.globalArgs.kubeconfig);
        const secrets = [kube, ...kubeSecrets(kube)];
        return await withWorkdir(async (dir, env) => {
          const kubePath = await writePrivate(dir, "kubeconfig", kube);
          const r = await runner.run([
            "uninstall",
            args.releaseName,
            "--namespace",
            args.namespace,
            "--kubeconfig",
            kubePath,
          ], env);
          let status: string;
          if (r.code === 0) status = "uninstalled";
          else if (notFound(args.releaseName).test(r.stderr)) {
            status = "absent";
          } else throw helmError("uninstall", r, secrets);
          ctx.logger.info("Release {status}", { status });
          const handle = await ctx.writeResource(
            "release",
            instance(args.namespace, args.releaseName),
            {
              releaseName: args.releaseName,
              namespace: args.namespace,
              status,
            },
          );
          return { dataHandles: [handle] };
        });
      },
    },
    status: {
      description:
        "helm status -o json for one release, stored as the release resource",
      arguments: StatusArgs,
      execute: async (args: z.infer<typeof StatusArgs>, ctx: Ctx) => {
        ctx.logger.info("Reading status of {release} in {namespace}", {
          release: args.releaseName,
          namespace: args.namespace,
        });
        const kube = kubeOf(ctx.globalArgs.kubeconfig);
        const secrets = [kube, ...kubeSecrets(kube)];
        return await withWorkdir(async (dir, env) => {
          const kubePath = await writePrivate(dir, "kubeconfig", kube);
          const out = await call(
            [
              "status",
              args.releaseName,
              "--namespace",
              args.namespace,
              "--kubeconfig",
              kubePath,
              "-o",
              "json",
            ],
            env,
            secrets,
          );
          const r = parseRelease(out, {
            releaseName: args.releaseName,
            namespace: args.namespace,
          });
          ctx.logger.info("Release status {status}", { status: r.info.status });
          const handle = await ctx.writeResource(
            "release",
            instance(args.namespace, args.releaseName),
            releaseData(r),
          );
          return { dataHandles: [handle] };
        });
      },
    },
    template: {
      description:
        "helm template: render the chart to a manifest file. Contacts no cluster; rendered output may contain secrets",
      arguments: TemplateArgs,
      execute: async (args: z.infer<typeof TemplateArgs>, ctx: Ctx) => {
        ctx.logger.info("Rendering {release} in {namespace}", {
          release: args.releaseName,
          namespace: args.namespace,
        });
        const chart = chartArg(args.chart, args.repoUrl);
        return await withWorkdir(async (dir, env) => {
          const valuesPath = args.valuesYaml === undefined
            ? undefined
            : await writePrivate(dir, "values.yaml", args.valuesYaml);
          const manifest = await call(
            [
              "template",
              args.releaseName,
              chart,
              ...repoFlags(args.repoUrl),
              "--version",
              args.version,
              "--namespace",
              args.namespace,
              ...valueFlags(valuesPath),
            ],
            env,
            [],
            args.valuesYaml !== undefined,
          );
          if (!ctx.createFileWriter) {
            throw new Error("createFileWriter is unavailable");
          }
          const w = ctx.createFileWriter(
            "manifest",
            instance(args.namespace, args.releaseName),
          );
          const handle = await w.writeText(manifest);
          ctx.logger.info("Stored manifest of {bytes} characters", {
            bytes: manifest.length,
          });
          return { dataHandles: [handle] };
        });
      },
    },
  },
};
