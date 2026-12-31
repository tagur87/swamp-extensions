/**
 * Unit tests for the @tagur/helm behavior.
 *
 * helm is replaced by a scripted runner, so no binary or cluster is used. The
 * runner records the args, the cleared environment and the private files
 * present during each call.
 */
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "@std/assert";
import { createModelTestContext } from "@swamp-club/swamp-testing";
import {
  chartArg,
  type HelmResult,
  kubeSecrets,
  model,
  redact,
  runner,
} from "./helm.ts";

type Ctx = Parameters<typeof model.methods.status.execute>[1];
type Call = {
  args: string[];
  env: Record<string, string>;
  kubeconfig?: string;
  kubeconfigMode?: number;
  values?: string;
};

const TOKEN = "TOKEN-SECRET-123";
const KUBE = [
  "apiVersion: v1",
  "clusters:",
  "- cluster:",
  "    server: https://k.example.com:6443",
  "  name: c",
  "users:",
  "- name: u",
  "  user:",
  `    token: ${TOKEN}`,
  "",
].join("\n");
const VALUES = "ipam: {mode: kubernetes}\n";
const RELEASE = JSON.stringify({
  name: "cilium",
  namespace: "kube-system",
  version: 3,
  info: { status: "deployed" },
  chart: {
    metadata: { name: "cilium", version: "1.20.6", appVersion: "1.20.6" },
  },
});
const ALLOWED_ENV = [
  "PATH",
  "HOME",
  "HELM_CACHE_HOME",
  "HELM_CONFIG_HOME",
  "HELM_DATA_HOME",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
];

async function capture(
  args: string[],
  env: Record<string, string>,
): Promise<Call> {
  const call: Call = { args, env };
  const flag = (name: string) => {
    const i = args.indexOf(name);
    return i < 0 ? undefined : args[i + 1];
  };
  const kp = flag("--kubeconfig");
  if (kp) {
    call.kubeconfig = await Deno.readTextFile(kp);
    call.kubeconfigMode = (await Deno.stat(kp)).mode! & 0o777;
  }
  const vp = flag("--values");
  if (vp) call.values = await Deno.readTextFile(vp);
  return call;
}

async function withRunner(
  results: Partial<HelmResult>[],
  fn: (calls: Call[]) => Promise<void>,
) {
  const calls: Call[] = [];
  const original = runner.run;
  runner.run = async (args, env) => {
    calls.push(await capture(args, env));
    return { code: 0, stdout: "", stderr: "", ...(results.shift() ?? {}) };
  };
  try {
    await fn(calls);
  } finally {
    runner.run = original;
  }
}

function ctx(globalArgs: Record<string, unknown> = { kubeconfig: KUBE }) {
  const c = createModelTestContext({ globalArgs });
  return { ...c, context: c.context as unknown as Ctx };
}

const INSTALL = {
  releaseName: "cilium",
  chart: "cilium/cilium",
  repoUrl: "https://helm.cilium.io/",
  version: "1.20.6",
  namespace: "kube-system",
  createNamespace: false,
  valuesYaml: VALUES,
  wait: true,
  timeout: "5m",
};

Deno.test("chartArg: repo prefix dropped, repoUrl required for names", () => {
  assertEquals(chartArg("cilium/cilium", "https://helm.cilium.io/"), "cilium");
  assertEquals(chartArg("cilium", "https://helm.cilium.io/"), "cilium");
  assertEquals(chartArg("oci://ghcr.io/x/y"), "oci://ghcr.io/x/y");
  assertEquals(chartArg("./charts/app"), "./charts/app");
  assertThrows(() => chartArg("cilium"), Error, "repoUrl is required");
  assertThrows(
    () => chartArg("oci://ghcr.io/x/y", "https://a.example.com"),
    Error,
    "does not apply",
  );
});

Deno.test("chartArg: rejects flag-like and empty names after the repo prefix", () => {
  for (const c of ["x/--description", "x/", "x/.."]) {
    assertThrows(
      () => chartArg(c, "https://h.example.com"),
      Error,
      "invalid chart name",
    );
  }
});

Deno.test("argument schemas reject flag injection and bad names", () => {
  const install = model.methods.install.arguments;
  assert(install.safeParse({ ...INSTALL, chart: "-evil" }).success === false);
  assert(install.safeParse({ ...INSTALL, version: "" }).success === false);
  assert(
    install.safeParse({ ...INSTALL, releaseName: "-x" }).success === false,
  );
  assert(
    install.safeParse({ ...INSTALL, namespace: "Kube_System" }).success ===
      false,
  );
  assert(
    install.safeParse({ ...INSTALL, timeout: "5 minutes" }).success === false,
  );
  assert(
    install.safeParse({ ...INSTALL, repoUrl: "file:///x" }).success === false,
  );
  assert(
    install.safeParse({ ...INSTALL, repoUrl: "https://u:p@h.example.com" })
      .success === false,
  );
  const parsed = install.parse({
    releaseName: "a",
    chart: "b",
    version: "1",
    repoUrl: "https://h.example.com",
  });
  assertEquals(parsed.namespace, "default");
  assertEquals(parsed.timeout, "5m");
  assertEquals(parsed.wait, true);
});

Deno.test("install: helm args, private kubeconfig and values, cleared env, release stored", async () => {
  const c = ctx();
  let home = "";
  Deno.env.set("SWAMP_HELM_LEAK_TEST", "1");
  await withRunner([{ stdout: RELEASE }], async (calls) => {
    const out = await model.methods.install.execute(INSTALL, c.context);
    assertEquals(out.dataHandles.length, 1);
    const [call] = calls;
    assertEquals(call.args.slice(0, 4), [
      "upgrade",
      "--install",
      "cilium",
      "cilium",
    ]);
    for (
      const pair of [
        ["--repo", "https://helm.cilium.io/"],
        ["--version", "1.20.6"],
        ["--namespace", "kube-system"],
        ["--timeout", "5m"],
        ["-o", "json"],
      ]
    ) {
      const i = call.args.indexOf(pair[0]);
      assertEquals(call.args[i + 1], pair[1]);
    }
    assert(call.args.includes("--wait"));
    assert(!call.args.includes("--create-namespace"));
    assertEquals(call.kubeconfig, KUBE);
    assertEquals(call.kubeconfigMode, 0o600);
    assertEquals(call.values, VALUES);
    for (const k of Object.keys(call.env)) assert(ALLOWED_ENV.includes(k), k);
    assert(call.env.PATH !== undefined);
    assert(!("SWAMP_HELM_LEAK_TEST" in call.env));
    home = call.env.HOME;
    assertEquals(call.env.HELM_CACHE_HOME, `${home}/cache`);
    assertEquals(call.env.HELM_CONFIG_HOME, `${home}/config`);
    assertEquals(call.env.HELM_DATA_HOME, `${home}/data`);
  });
  Deno.env.delete("SWAMP_HELM_LEAK_TEST");
  const written = c.getWrittenResources();
  assertEquals(written.length, 1);
  assertEquals(written[0].name, "kube-system_cilium");
  assertEquals(written[0].data.status, "deployed");
  assertEquals(written[0].data.revision, 3);
  assertEquals(written[0].data.appVersion, "1.20.6");
  let gone = false;
  try {
    await Deno.stat(home);
  } catch (e) {
    gone = e instanceof Deno.errors.NotFound;
  }
  assert(gone, "temp dir removed after success");
});

Deno.test("install: failure removes temp dir and redacts kubeconfig secrets", async () => {
  const c = ctx();
  let home = "";
  await withRunner(
    [{ code: 1, stderr: `Error: unauthorized for token ${TOKEN}` }],
    async (calls) => {
      const err = await assertRejects(
        () =>
          model.methods.install.execute(
            { ...INSTALL, valuesYaml: undefined },
            c.context,
          ),
        Error,
      );
      assertStringIncludes(err.message, "[redacted]");
      assert(!err.message.includes(TOKEN));
      home = calls[0].env.HOME;
    },
  );
  let gone = false;
  try {
    await Deno.stat(home);
  } catch (e) {
    gone = e instanceof Deno.errors.NotFound;
  }
  assert(gone, "temp dir removed after failure");
});

Deno.test("install: invalid release JSON fails instead of reporting deployed", async () => {
  const c = ctx();
  await withRunner([{ stdout: "not json" }], async () => {
    await assertRejects(
      () => model.methods.install.execute(INSTALL, c.context),
      Error,
      "invalid release JSON",
    );
  });
  assertEquals(c.getWrittenResources().length, 0);
});

Deno.test("install: helm output is hidden from errors when valuesYaml is set", async () => {
  const c = ctx();
  await withRunner(
    [{ code: 1, stderr: 'Invalid value: "hunter2"' }],
    async () => {
      const err = await assertRejects(
        () =>
          model.methods.install.execute(
            { ...INSTALL, valuesYaml: "adminPassword: hunter2\n" },
            c.context,
          ),
        Error,
      );
      assert(!err.message.includes("hunter2"));
      assertStringIncludes(err.message, "output hidden");
    },
  );
});

Deno.test("install: rejects non-deployed status and a different release name", async () => {
  const c = ctx();
  const failed = JSON.parse(RELEASE);
  failed.info.status = "failed";
  await withRunner([{ stdout: JSON.stringify(failed) }], async () => {
    await assertRejects(
      () => model.methods.install.execute(INSTALL, c.context),
      Error,
      "expected deployed",
    );
  });
  const other = JSON.parse(RELEASE);
  other.name = "other";
  await withRunner([{ stdout: JSON.stringify(other) }], async () => {
    await assertRejects(
      () => model.methods.install.execute(INSTALL, ctx().context),
      Error,
      "different release",
    );
  });
  assertEquals(c.getWrittenResources().length, 0);
});

Deno.test("install: missing kubeconfig and oci with repoUrl fail before helm runs", async () => {
  const c = ctx({});
  await withRunner([], async (calls) => {
    await assertRejects(
      () => model.methods.install.execute(INSTALL, c.context),
      Error,
      "kubeconfig global argument is required",
    );
    await assertRejects(
      () =>
        model.methods.install.execute(
          { ...INSTALL, chart: "oci://ghcr.io/x/y" },
          ctx().context,
        ),
      Error,
      "does not apply",
    );
    assertEquals(calls.length, 0);
  });
});

Deno.test("uninstall: uninstalled, absent on not found, fails on other errors", async () => {
  const args = { releaseName: "cilium", namespace: "kube-system" };

  const ok = ctx();
  await withRunner([{}], async (calls) => {
    await model.methods.uninstall.execute(args, ok.context);
    assert(!calls[0].args.includes("--ignore-not-found"));
  });
  assertEquals(ok.getWrittenResources()[0].data.status, "uninstalled");

  const gone = ctx();
  await withRunner(
    [{
      code: 1,
      stderr:
        "Error: uninstall: Release not loaded: cilium: release: not found\n",
    }],
    async () => {
      await model.methods.uninstall.execute(args, gone.context);
    },
  );
  assertEquals(gone.getWrittenResources()[0].data.status, "absent");

  // WHY: these mention a release or a not-found but are real failures.
  for (
    const stderr of [
      "uninstallation completed with 2 error(s): wait failed; uninstall: Failed to purge the release: release: not found",
      'Error: secrets "sh.helm.release.v1.cilium.v1" not found',
      'Error: namespaces "release-x" not found',
    ]
  ) {
    const t = ctx();
    await withRunner([{ code: 1, stderr }], async () => {
      await assertRejects(
        () => model.methods.uninstall.execute(args, t.context),
        Error,
        "uninstall failed",
      );
    });
    assertEquals(t.getWrittenResources().length, 0);
  }

  const bad = ctx();
  await withRunner([{ code: 1, stderr: "Error: Unauthorized" }], async () => {
    await assertRejects(
      () => model.methods.uninstall.execute(args, bad.context),
      Error,
      "uninstall failed",
    );
  });
  assertEquals(bad.getWrittenResources().length, 0);
});

Deno.test("status: parses release and stores it; bad JSON fails", async () => {
  const c = ctx();
  const { chart: _, ...noChart } = JSON.parse(RELEASE);
  await withRunner([{ stdout: JSON.stringify(noChart) }], async (calls) => {
    await model.methods.status.execute(
      { releaseName: "cilium", namespace: "kube-system" },
      c.context,
    );
    assertEquals(calls[0].args.slice(0, 2), ["status", "cilium"]);
    assert(calls[0].args.includes("--kubeconfig"));
  });
  assertEquals(c.getWrittenResources()[0].data.status, "deployed");
  assertEquals(c.getWrittenResources()[0].data.chart, undefined);

  const bad = ctx();
  await withRunner([{ stdout: JSON.stringify({ name: "x" }) }], async () => {
    await assertRejects(
      () =>
        model.methods.status.execute(
          { releaseName: "x", namespace: "default" },
          bad.context,
        ),
      Error,
      "missing fields",
    );
  });
});

Deno.test("template: renders without kubeconfig and stores the manifest file", async () => {
  const c = ctx({});
  const manifest = "apiVersion: v1\nkind: ConfigMap\n";
  await withRunner([{ stdout: manifest }], async (calls) => {
    await model.methods.template.execute(
      {
        releaseName: "cilium",
        chart: "cilium",
        repoUrl: "https://helm.cilium.io/",
        version: "1.20.6",
        namespace: "kube-system",
        valuesYaml: VALUES,
      },
      c.context,
    );
    assert(!calls[0].args.includes("--kubeconfig"));
    assertEquals(calls[0].values, VALUES);
  });
  const files = c.getWrittenFiles();
  assertEquals(files.length, 1);
  assertEquals(new TextDecoder().decode(files[0].content), manifest);
});

Deno.test("kubeSecrets: reads JSON, flow, quoted and proxy forms; rejects invalid YAML", () => {
  assertEquals(
    kubeSecrets(
      JSON.stringify({ users: [{ name: "u", user: { token: "tok-json-1" } }] }),
    ),
    ["tok-json-1"],
  );
  assertEquals(
    kubeSecrets("users:\n- user: {password: 'pw with space'}\n"),
    ["pw with space"],
  );
  assertEquals(
    kubeSecrets(
      "clusters:\n- cluster:\n    proxy-url: http://u:pw@p.example.com:3128\n",
    ),
    ["http://u:pw@p.example.com:3128"],
  );
  assertThrows(() => kubeSecrets("users: [unclosed"), Error, "not valid YAML");
});

Deno.test("kubeSecrets and redact", () => {
  assertEquals(kubeSecrets(KUBE), [TOKEN]);
  assertEquals(
    redact(`a ${TOKEN} b ${TOKEN}`, [TOKEN, ""]),
    "a [redacted] b [redacted]",
  );
});
