import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1";
import {
  configPath,
  diagnose,
  ensureAll,
  fetchRows,
  HOOK,
  mapLimit,
  model,
  runSetup,
  runSync,
  valid,
} from "./aws-sso.ts";
import {
  browserCommand,
  browserDir,
  chromiumProfiles,
  firefoxProfiles,
  listBrowserProfiles,
  loginInBrowser,
  validBrowser,
} from "./browsers.ts";
import {
  BEGIN,
  conflicts,
  END,
  joinConfig,
  LEGACY_MARK,
  profileBlocks,
  profileNames,
  profileSections,
  renderBlock,
  sessionNames,
  splitConfig,
} from "./config.ts";

const sessions = [{ name: "WORK", browser: "chrome:Default" }, {
  name: "LAB",
  browser: "chrome:Profile 3",
}];
const baseArgs = {
  startUrl: "https://example.awsapps.com/start",
  region: "us-east-1",
  sessions,
  hook: "~/.aws/awsenv.sh",
};
const setupArgs = { shell: false, force: false, dryRun: false };

type Home = { home: string; g: typeof baseArgs & { config: string } };

async function withHome(fn: (h: Home) => Promise<void>) {
  const home = await Deno.makeTempDir();
  const old = Deno.env.get("HOME");
  const oldCfg = Deno.env.get("AWS_CONFIG_FILE");
  Deno.env.set("HOME", home);
  Deno.env.delete("AWS_CONFIG_FILE");
  try {
    await fn({ home, g: { ...baseArgs, config: `${home}/.aws/config` } });
  } finally {
    Deno.env.set("HOME", old!);
    if (oldCfg !== undefined) Deno.env.set("AWS_CONFIG_FILE", oldCfg);
    await Deno.remove(home, { recursive: true });
  }
}

async function putToken(
  home: string,
  session: string,
  expiresAt = "2099-01-01T00:00:00Z",
) {
  const d = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(session),
  );
  const h = [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  await Deno.mkdir(`${home}/.aws/sso/cache`, { recursive: true });
  await Deno.writeTextFile(
    `${home}/.aws/sso/cache/${h}.json`,
    JSON.stringify({ accessToken: "t", expiresAt }),
  );
}

async function withFakeAws(
  home: string,
  script: string,
  fn: () => Promise<void>,
) {
  await Deno.mkdir(`${home}/bin`, { recursive: true });
  await Deno.writeTextFile(`${home}/bin/aws`, `#!/bin/sh\n${script}\n`, {
    mode: 0o755,
  });
  const old = Deno.env.get("PATH")!;
  Deno.env.set("PATH", `${home}/bin:${old}`);
  try {
    await fn();
  } finally {
    Deno.env.set("PATH", old);
  }
}

const read = (p: string) => Deno.readTextFile(p);
const exists = async (p: string) => !!(await Deno.stat(p).catch(() => null));

// ---- browsers ----

Deno.test("browser spec validation", () => {
  for (
    const ok of [
      "chrome:Default",
      "chrome:Profile 3",
      "firefox:work",
      "default",
      "cmd:open -a Safari {url}",
    ]
  ) assertEquals(validBrowser(ok), true, ok);
  for (const bad of ["safari", "chrome:", "chrome", "cmd:", "default\nx"]) {
    assertEquals(validBrowser(bad), false, bad);
  }
});

Deno.test("browser commands", async () => {
  const url = "https://x/y";
  assertEquals((await browserCommand("chrome:Profile 3", url, "darwin")).cmd, [
    "open",
    "-na",
    "Google Chrome",
    "--args",
    "--profile-directory=Profile 3",
    url,
  ]);
  assertEquals((await browserCommand("firefox:work", url, "darwin")).cmd, [
    "open",
    "-na",
    "Firefox",
    "--args",
    "-P",
    "work",
    url,
  ]);
  assertEquals((await browserCommand("default", url, "darwin")).cmd, [
    "open",
    url,
  ]);
  assertEquals((await browserCommand("default", url, "linux")).cmd, [
    "xdg-open",
    url,
  ]);
  const only = (b: string) => (x: string) => Promise.resolve(x === b);
  assertEquals(
    (await browserCommand(
      "chrome:Default",
      url,
      "linux",
      only("google-chrome-stable"),
    )).cmd,
    ["google-chrome-stable", "--profile-directory=Default", url],
  );
  await assertRejects(
    () => browserCommand("brave:Default", url, "linux", only("nothing")),
    Error,
    "not found in PATH",
  );
  const c = await browserCommand("cmd:open -a Safari {url}", url, "darwin");
  assertEquals(c.cmd, ["sh", "-c", 'open -a Safari "$AWSSO_URL"']);
  assertEquals(c.env, { AWSSO_URL: url });
  assertEquals(
    (await browserCommand("cmd:echo", url, "linux")).cmd[2],
    'echo "$AWSSO_URL"',
  );
  await assertRejects(
    () => browserCommand("chrome:Default", url, "windows"),
    Error,
    "macOS and Linux only",
  );
});

Deno.test("login opens the printed URL in the session's browser and waits for the CLI", async () => {
  await withHome(async ({ home }) => {
    await withFakeAws(
      home,
      `[ "$1 $2 $3 $4 $5" = "sso login --sso-session WORK --no-browser" ] || exit 9\necho "Please visit the following URL:"\necho\necho "https://oidc.example/authorize?x=1"\nsleep 0.3\necho done`,
      async () => {
        const out = `${home}/opened`;
        await loginInBrowser("WORK", `cmd:printf %s {url} > ${out}`);
        for (let i = 0; i < 40 && !(await exists(out)); i++) {
          await new Promise((r) => setTimeout(r, 50));
        }
        assertEquals(await read(out), "https://oidc.example/authorize?x=1");
      },
    );
    await withFakeAws(home, `echo "no url here"\nexit 1`, async () => {
      await assertRejects(
        () => loginInBrowser("WORK", "default"),
        Error,
        "printed no login URL",
      );
    });
  });
});

Deno.test("browser profile parsing", () => {
  const state = JSON.stringify({
    profile: {
      info_cache: {
        Default: { name: "Work", user_name: "a@b.c" },
        "Profile 3": { name: "Lab" },
      },
    },
  });
  assertEquals(chromiumProfiles("chrome", state), [
    { spec: "chrome:Default", name: "Work", account: "a@b.c" },
    { spec: "chrome:Profile 3", name: "Lab" },
  ]);
  assertEquals(chromiumProfiles("edge", "{}"), []);
  assertEquals(
    firefoxProfiles(
      "[Profile0]\r\nName=default-release\nPath=x\n[Profile1]\nName=work\n",
    ).map((p) => p.spec),
    ["firefox:default-release", "firefox:work"],
  );
  assertEquals(
    browserDir("brave", "linux", "/h"),
    "/h/.config/BraveSoftware/Brave-Browser",
  );
  assertEquals(browserDir("chrome", "windows", "/h"), undefined);
});

Deno.test("listBrowserProfiles reads a profile list and explains a missing browser", async () => {
  const home = await Deno.makeTempDir();
  try {
    await assertRejects(
      () => listBrowserProfiles("chrome", home),
      Error,
      "no chrome profiles found",
    );
    const dir = browserDir("chrome", Deno.build.os, home)!;
    await Deno.mkdir(dir, { recursive: true });
    await Deno.writeTextFile(
      `${dir}/Local State`,
      JSON.stringify({ profile: { info_cache: { Default: { name: "Me" } } } }),
    );
    assertEquals(
      (await listBrowserProfiles("chrome", home)).profiles[0].spec,
      "chrome:Default",
    );
  } finally {
    await Deno.remove(home, { recursive: true });
  }
});

// ---- managed block ----

const conf = {
  startUrl: baseArgs.startUrl,
  region: baseArgs.region,
  sessions: ["WORK", "LAB"],
};
const profile =
  "[profile acct/Admin]\nsso_session = WORK\nsso_account_id = 1\nsso_role_name = Admin\nregion = us-east-1\n";

Deno.test("managed block: split, join, and text outside is kept", () => {
  const user =
    "[default]\nregion = eu-west-1\n\n[profile mine]\nrole_arn = x\n";
  const none = splitConfig(user);
  assertEquals(none.block, undefined);
  const withBlock = joinConfig(none, renderBlock(conf, [profile]));
  assertStringIncludes(withBlock, user.trimEnd());
  const again = splitConfig(withBlock);
  assertEquals(again.before.trim(), user.trim());
  assertEquals(profileNames(again.block!), ["acct/Admin"]);
  assertEquals(sessionNames(again.block!), ["WORK", "LAB"]);
  // text after the block survives, and a second join changes nothing
  const trailing = withBlock + "\n[profile after]\nx = 1\n";
  const p2 = splitConfig(trailing);
  assertEquals(p2.after.trim(), "[profile after]\nx = 1");
  const rejoined = joinConfig(p2, renderBlock(conf, [profile]));
  assertEquals(
    joinConfig(splitConfig(rejoined), renderBlock(conf, [profile])),
    rejoined,
  );
  assertEquals(profileSections(p2.block!).length, 1);
});

Deno.test("managed block: unbalanced markers, legacy files, conflicts", () => {
  assertEquals(splitConfig("").block, undefined);
  for (const bad of [`${BEGIN}\nx\n`, `x\n${END}\n`]) {
    try {
      splitConfig(bad);
      throw new Error("should have thrown");
    } catch (e) {
      assertStringIncludes((e as Error).message, "without its partner");
    }
  }
  const legacy =
    `${LEGACY_MARK}. old\n\n[sso-session WORK]\nx = 1\n\n${profile}`;
  const parts = splitConfig(legacy);
  assertEquals(parts.legacy, true);
  assertEquals(
    joinConfig(parts, renderBlock(conf, profileSections(parts.block!)))
      .startsWith(BEGIN),
    true,
  );

  const mine = splitConfig(
    "[profile acct/Admin]\nx = 1\n\n[sso-session WORK]\ny = 1\n",
  );
  assertEquals(conflicts(mine, ["acct/Admin", "other"], ["WORK", "LAB"]), [
    "[profile acct/Admin]",
    "[sso-session WORK]",
  ]);
});

Deno.test("configPath follows AWS_CONFIG_FILE", async () => {
  await withHome(({ home }) => {
    assertEquals(configPath({}), `${home}/.aws/config`);
    Deno.env.set("AWS_CONFIG_FILE", "/tmp/elsewhere");
    try {
      assertEquals(configPath({}), "/tmp/elsewhere");
      assertEquals(configPath({ config: "~/x" }), `${home}/x`);
    } finally {
      Deno.env.delete("AWS_CONFIG_FILE");
    }
    return Promise.resolve();
  });
});

// ---- setup ----

Deno.test("setup writes only the managed block and keeps the user's own config", async () => {
  await withHome(async ({ g }) => {
    const own =
      "[default]\nregion = eu-west-1\n\n[profile mine]\nrole_arn = arn:aws:iam::1:role/x\n";
    await Deno.mkdir(g.config.replace(/\/[^/]*$/, ""), { recursive: true });
    await Deno.writeTextFile(g.config, own);
    await Deno.chmod(g.config, 0o640);

    const dry = await runSetup(g, { ...setupArgs, dryRun: true });
    assertEquals(dry.dryRun, true);
    assertEquals(dry.changes[0].action, "updated");
    assertEquals(await read(g.config), own);

    const first = await runSetup(g, setupArgs);
    assertEquals(first.changes.map((c) => c.action), ["updated"]);
    assertEquals(await read(first.changes[0].backup!), own);
    const text = await read(g.config);
    assertStringIncludes(text, own.trimEnd());
    assertEquals(sessionNames(text), ["WORK", "LAB"]);
    assertEquals((await Deno.stat(g.config)).mode! & 0o777, 0o640);
    assertEquals(
      first.doctor.checks.find((c) => c.check === "config")!.ok,
      true,
    );

    assertEquals((await runSetup(g, setupArgs)).changes.map((c) => c.action), [
      "unchanged",
    ]);
  });
});

Deno.test("setup creates a missing config, keeps synced profiles, and refuses name clashes", async () => {
  await withHome(async ({ g }) => {
    assertEquals((await runSetup(g, setupArgs)).changes[0].action, "created");
    assertEquals((await Deno.stat(g.config)).mode! & 0o777, 0o600);

    // profiles already in the block survive a later setup
    const parts = splitConfig(await read(g.config));
    await Deno.writeTextFile(
      g.config,
      joinConfig(parts, renderBlock(conf, [profile])),
    );
    await runSetup({
      ...g,
      sessions: [...sessions, { name: "NEW", browser: "default" }],
    }, setupArgs);
    const after = await read(g.config);
    assertEquals(profileNames(after), ["acct/Admin"]);
    assertEquals(sessionNames(after), ["WORK", "LAB", "NEW"]);
  });
  await withHome(async ({ g }) => {
    await Deno.mkdir(g.config.replace(/\/[^/]*$/, ""), { recursive: true });
    await Deno.writeTextFile(
      g.config,
      "[sso-session WORK]\nsso_start_url = https://mine\n",
    );
    await assertRejects(
      () => runSetup(g, setupArgs),
      Error,
      "already defines [sso-session WORK] outside the managed block",
    );
    assertEquals(
      await read(g.config),
      "[sso-session WORK]\nsso_start_url = https://mine\n",
    );
  });
});

Deno.test("setup adopts a file written by the awsso shell script", async () => {
  await withHome(async ({ g }) => {
    await Deno.mkdir(g.config.replace(/\/[^/]*$/, ""), { recursive: true });
    await Deno.writeTextFile(
      g.config,
      `${LEGACY_MARK}. old\n\n[sso-session WORK]\nx = 1\n\n${profile}`,
    );
    await runSetup(g, setupArgs);
    const text = await read(g.config);
    assertEquals(text.startsWith(BEGIN), true);
    assertEquals(profileNames(text), ["acct/Admin"]);
    assertEquals(text.includes(LEGACY_MARK), false);
  });
});

Deno.test("shell hook: file, force, rc line, dry run", async () => {
  await withHome(async ({ home, g }) => {
    const rc = `${home}/.zshrc`;
    await Deno.writeTextFile(rc, "export A=1");
    const a = { ...setupArgs, shell: true, rcFile: rc };

    const dry = await runSetup(g, { ...a, dryRun: true });
    assertEquals(dry.changes.map((c) => c.action), [
      "created",
      "created",
      "updated",
    ]);
    assertEquals(await exists(`${home}/.aws/awsenv.sh`), false);
    assertEquals(await read(rc), "export A=1");

    const r1 = await runSetup(g, a);
    assertEquals(r1.changes.slice(1).map((c) => c.action), [
      "created",
      "updated",
    ]);
    assertEquals(await read(`${home}/.aws/awsenv.sh`), HOOK);
    assertStringIncludes(await read(rc), '. "$HOME/.aws/awsenv.sh"');
    assertEquals((await runSetup(g, a)).changes.map((c) => c.action), [
      "unchanged",
      "unchanged",
      "unchanged",
    ]);

    // a hook setup did not write needs force, and nothing is written before the check
    await Deno.writeTextFile(`${home}/.aws/awsenv.sh`, "mine\n");
    await Deno.remove(g.config);
    await assertRejects(() => runSetup(g, a), Error, "force");
    assertEquals(await exists(g.config), false);
    const forced = await runSetup(g, { ...a, force: true });
    assertEquals(forced.changes[1].action, "updated");
    assertEquals(await read(forced.changes[1].backup!), "mine\n");
  });
});

Deno.test("hook parses as POSIX sh and defines awsenv", async () => {
  const f = await Deno.makeTempFile();
  try {
    await Deno.writeTextFile(f, HOOK);
    assertEquals(
      (await new Deno.Command("sh", { args: ["-n", f] }).output()).success,
      true,
    );
    assertStringIncludes(HOOK, "awsenv()");
  } finally {
    await Deno.remove(f);
  }
});

// ---- doctor ----

Deno.test("doctor checks browsers and the session entries", async () => {
  await withHome(async ({ g }) => {
    const before = await diagnose(g);
    assertEquals(before.checks.filter((c) => !c.ok).map((c) => c.check), [
      "config",
    ]);
    assertStringIncludes(
      before.checks.find((c) => c.check === "config")!.fix!,
      "setup",
    );
    await runSetup(g, setupArgs);
    assertEquals((await diagnose(g)).checks.filter((c) => !c.ok), []);
    const bad = await diagnose({
      ...g,
      sessions: [{ name: "WORK", browser: "safari" }],
    });
    assertEquals(bad.ok, false);
    assertEquals(bad.checks.filter((c) => !c.ok).map((c) => c.check), [
      "browser WORK",
    ]);
  });
});

// ---- tokens, login ----

Deno.test("a token is valid by its cached expiry, with no aws call", async () => {
  await withHome(async ({ home }) => {
    const now = Date.parse("2026-12-07T00:00:00Z");
    await putToken(home, "FRESH", "2026-12-07T01:00:00Z");
    await putToken(home, "SOON", "2026-12-07T00:00:30Z");
    await putToken(home, "OLD", "2026-12-06T00:00:00Z");
    assertEquals(await valid("FRESH", now), true);
    assertEquals(await valid("SOON", now), false);
    assertEquals(await valid("OLD", now), false);
    assertEquals(await valid("MISSING", now), false);
  });
});

const fakeLogin = `case "$1 $2" in
  "sso login")
    echo "Please visit the following URL:"; echo; echo "https://oidc.example/$4"; echo
    sleep 1
    h=$(printf %s "$4" | shasum | cut -d' ' -f1)
    mkdir -p "$HOME/.aws/sso/cache"
    printf '{"accessToken":"t","expiresAt":"2099-01-01T00:00:00Z"}' > "$HOME/.aws/sso/cache/$h.json" ;;
  *) exit 1 ;;
esac`;

Deno.test("sessions that need a login log in at the same time, and login never writes the config", async () => {
  await withHome(async ({ home, g }) => {
    await runSetup(g, setupArgs);
    const configBefore = await read(g.config);
    await withFakeAws(home, fakeLogin, async () => {
      const gg = {
        ...g,
        sessions: [{
          name: "WORK",
          browser: `cmd:printf %s {url} > ${home}/work`,
        }, { name: "LAB", browser: `cmd:printf %s {url} > ${home}/lab` }],
      };
      const t0 = performance.now();
      const states = await ensureAll(gg, ["WORK", "LAB"]);
      const secs = (performance.now() - t0) / 1000;
      assertEquals(states, { WORK: "logged-in", LAB: "logged-in" });
      if (secs >= 1.8) {
        throw new Error(`logins ran one after the other (${secs.toFixed(1)}s)`);
      }
      for (let i = 0; i < 40 && !(await exists(`${home}/lab`)); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assertEquals(await read(`${home}/work`), "https://oidc.example/WORK");
      assertEquals(await read(`${home}/lab`), "https://oidc.example/LAB");
      assertEquals(await ensureAll(gg, ["WORK", "LAB"]), {
        WORK: "valid",
        LAB: "valid",
      });
    });
    assertEquals(await read(g.config), configBefore);
  });
});

Deno.test("login asks for setup when the session entries are missing, before opening any browser", async () => {
  await withHome(async ({ home, g }) => {
    await withFakeAws(home, fakeLogin, async () => {
      await assertRejects(
        () => ensureAll(g, ["WORK", "LAB"]),
        Error,
        "run the setup method first",
      );
      assertEquals(await exists(`${home}/.aws/sso/cache`), false);
    });
  });
});

// ---- sync ----

Deno.test("mapLimit keeps order and never exceeds the limit", async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3, 0], 2, async (n) => {
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, n * 5));
    running--;
    return n * 10;
  });
  assertEquals(out, [50, 10, 40, 20, 30, 0]);
  assertEquals(peak, 2);
  assertEquals(await mapLimit([], 3, (x) => Promise.resolve(x)), []);
});

const fakeSso = `case "$2" in
  list-accounts) echo '{"accountList":[{"accountId":"1","accountName":"a 1"},{"accountId":"2","accountName":"a2"},{"accountId":"3","accountName":"a3"},{"accountId":"4","accountName":"a4"},{"accountId":"5","accountName":"a5"},{"accountId":"6","accountName":"a6"}]}' ;;
  list-account-roles) sleep 0.4; echo '{"roleList":[{"roleName":"Admin"},{"roleName":"Read"}]}' ;;
  *) exit 1 ;;
esac`;

Deno.test("role lookups run in parallel and rows stay complete", async () => {
  await withHome(async ({ home }) => {
    await putToken(home, "WORK");
    await withFakeAws(home, fakeSso, async () => {
      const t0 = performance.now();
      const rows = await fetchRows(conf, "WORK");
      const secs = (performance.now() - t0) / 1000;
      assertEquals(rows.length, 12);
      assertEquals(rows[0], {
        session: "WORK",
        accountId: "1",
        account: "a-1",
        role: "Admin",
      });
      assertEquals(rows.at(-1)!.accountId, "6");
      if (secs >= 1.5) {
        throw new Error(
          `role lookups ran one after the other (${secs.toFixed(1)}s)`,
        );
      }
    });
  });
});

Deno.test("sync rewrites only the managed block, backs up, and is idempotent", async () => {
  await withHome(async ({ home, g }) => {
    await putToken(home, "WORK");
    await putToken(home, "LAB");
    const own =
      "[default]\nregion = eu-west-1\n\n[profile mine]\nrole_arn = x\n";
    await Deno.mkdir(`${home}/.aws`, { recursive: true });
    await Deno.writeTextFile(g.config, own);
    await runSetup(g, setupArgs);
    await withFakeAws(home, fakeSso, async () => {
      const dry = await runSync(g, { dryRun: true });
      assertEquals([dry.written, dry.before, dry.after], [false, 0, 24]);
      assertEquals(profileNames(await read(g.config)), ["mine"]);

      const live = await runSync(g, { dryRun: false });
      assertEquals(live.written, true);
      assertEquals(live.added.length, live.after);
      assertEquals(await exists(live.backup!), true);
      const text = await read(g.config);
      assertStringIncludes(text, own.trimEnd());
      assertEquals(profileNames(text).includes("mine"), true);
      // the same account and role from both sessions: both kept, told apart by the session
      assertEquals(
        profileNames(splitConfig(text).block!).includes("WORK/a-1/Admin"),
        true,
      );
      assertEquals(
        profileNames(splitConfig(text).block!).includes("LAB/a-1/Admin"),
        true,
      );

      const again = await runSync(g, { dryRun: false });
      assertEquals([again.written, again.added, again.removed], [
        false,
        [],
        [],
      ]);
      assertEquals(await read(g.config), text);
    });
  });
});

Deno.test("sync stops without writing when a name is already defined outside the block", async () => {
  await withHome(async ({ home, g }) => {
    await putToken(home, "WORK");
    await putToken(home, "LAB");
    await Deno.mkdir(`${home}/.aws`, { recursive: true });
    await Deno.writeTextFile(g.config, "[profile WORK/a-1/Admin]\nx = 1\n");
    await withFakeAws(home, fakeSso, async () => {
      await assertRejects(
        () => runSync(g, { dryRun: false }),
        Error,
        "[profile WORK/a-1/Admin] outside the managed block",
      );
      assertEquals(await read(g.config), "[profile WORK/a-1/Admin]\nx = 1\n");
    });
  });
});

// Swamp checks a method's arguments against the behavior's global arguments, so a shared name breaks the method.
Deno.test("no method argument reuses a global argument name", () => {
  const globals = Object.keys(
    (model.globalArguments as unknown as { shape: Record<string, unknown> })
      .shape,
  );
  for (const [name, m] of Object.entries(model.methods)) {
    const own = Object.keys(
      (m.arguments as unknown as { shape: Record<string, unknown> }).shape,
    );
    assertEquals(own.filter((k) => globals.includes(k)), [], `method ${name}`);
  }
});

Deno.test("the method table matches the README", () => {
  assertEquals(Object.keys(model.methods).sort(), [
    "browserProfiles",
    "doctor",
    "login",
    "setup",
    "status",
    "sync",
  ]);
});

Deno.test("the aws CLI is pointed at the managed config file for login and refresh", async () => {
  await withHome(async ({ home, g }) => {
    const custom = `${home}/elsewhere/my-config`;
    const gg = { ...g, config: custom };
    await runSetup(gg, setupArgs);

    // login: the CLI must read the same file the extension manages
    await withFakeAws(
      home,
      `printf %s "$AWS_CONFIG_FILE" > "$HOME/seen-login"\necho "https://oidc.example/x"\nh=$(printf %s "$4" | shasum | cut -d' ' -f1)\nmkdir -p "$HOME/.aws/sso/cache"\nprintf '{"accessToken":"t","expiresAt":"2099-01-01T00:00:00Z"}' > "$HOME/.aws/sso/cache/$h.json"`,
      async () => {
        await ensureAll({
          ...gg,
          sessions: [{ name: "WORK", browser: "cmd:true" }],
        }, ["WORK"]);
      },
    );
    assertEquals(await read(`${home}/seen-login`), custom);

    // refresh: sts get-caller-identity --profile reads the same file, and renews the token
    await Deno.remove(`${home}/.aws/sso`, { recursive: true });
    await putToken(home, "LAB", "2020-01-01T00:00:00Z");
    const text = await read(custom);
    await Deno.writeTextFile(
      custom,
      text +
        "\n[profile p]\nsso_session = LAB\nsso_account_id = 1\nsso_role_name = R\n",
    );
    await withFakeAws(
      home,
      `[ "$1 $2" = "sts get-caller-identity" ] || exit 9\nprintf %s "$AWS_CONFIG_FILE" > "$HOME/seen-refresh"\nh=$(printf %s LAB | shasum | cut -d' ' -f1)\nprintf '{"accessToken":"t","expiresAt":"2099-01-01T00:00:00Z"}' > "$HOME/.aws/sso/cache/$h.json"`,
      async () => {
        assertEquals(await ensureAll(gg, ["LAB"]), { LAB: "refreshed" });
      },
    );
    assertEquals(await read(`${home}/seen-refresh`), custom);
  });
});

// ---- review findings ----

Deno.test("an unreadable config stops setup and doctor, and is never replaced", async () => {
  await withHome(async ({ g }) => {
    await Deno.mkdir(g.config.replace(/\/[^/]*$/, ""), { recursive: true });
    await Deno.writeTextFile(g.config, "[default]\n# precious\n");
    await Deno.chmod(g.config, 0o000);
    try {
      await assertRejects(
        () => runSetup(g, setupArgs),
        Error,
        "Nothing was changed",
      );
      const d = await diagnose(g);
      assertEquals(d.checks.find((c) => c.check === "config")!.ok, false);
    } finally {
      await Deno.chmod(g.config, 0o600);
    }
    assertEquals(await read(g.config), "[default]\n# precious\n");
  });
});

Deno.test("a symlinked config stays a symlink and the target is updated", async () => {
  await withHome(async ({ home, g }) => {
    await Deno.mkdir(`${home}/dotfiles`, { recursive: true });
    await Deno.mkdir(`${home}/.aws`, { recursive: true });
    await Deno.writeTextFile(
      `${home}/dotfiles/aws-config`,
      "[default]\nregion = eu-west-1\n",
    );
    await Deno.symlink(`${home}/dotfiles/aws-config`, g.config);
    const r = await runSetup(g, setupArgs);
    assertEquals((await Deno.lstat(g.config)).isSymlink, true);
    assertStringIncludes(await read(`${home}/dotfiles/aws-config`), BEGIN);
    assertStringIncludes(
      await read(r.changes[0].backup!),
      "region = eu-west-1",
    );
    assertEquals(
      [...Deno.readDirSync(`${home}/dotfiles`)].filter((e) =>
        e.name.includes(".tmp-")
      ),
      [],
    );
  });
});

Deno.test("an edit made to the config while sync is running is kept", async () => {
  await withHome(async ({ home, g }) => {
    await putToken(home, "WORK");
    await putToken(home, "LAB");
    await runSetup(g, setupArgs);
    await withFakeAws(home, fakeSso, async () => {
      const run = runSync(g, { dryRun: false });
      await new Promise((r) => setTimeout(r, 250)); // the role lookups take longer than this
      await Deno.writeTextFile(
        g.config,
        (await read(g.config)) + "\n[profile added-by-hand]\nx = 1\n",
      );
      await run;
    });
    assertEquals(
      profileNames(await read(g.config)).includes("added-by-hand"),
      true,
    );
  });
});

Deno.test("profile names never collide inside the block", () => {
  const row = (accountId: string, account: string, session = "WORK") => ({
    session,
    accountId,
    account,
    role: "Admin",
  });
  const names = (rows: ReturnType<typeof row>[]) =>
    profileNames(profileBlocks(conf, rows).join("\n"));
  // "Prod 1" and "Prod-1" clean up to the same text
  assertEquals(names([row("1", "Prod-1"), row("2", "Prod-1")]), [
    "WORK/Prod-1/Admin-1",
    "WORK/Prod-1/Admin-2",
  ]);
  // same account from two sessions: still told apart by the session
  assertEquals(names([row("1", "a", "LAB"), row("1", "a", "WORK")]), [
    "LAB/a/Admin",
    "WORK/a/Admin",
  ]);
  // nothing special for a normal account
  assertEquals(names([row("1", "a"), row("2", "b")]), ["a/Admin", "b/Admin"]);
});

Deno.test("a browser that cannot be opened ends the login instead of leaving the CLI waiting", async () => {
  await withHome(async ({ home }) => {
    await withFakeAws(
      home,
      `echo $$ > "$HOME/pid"\necho "https://oidc.example/x"\nexec sleep 30`,
      async () => {
        const t0 = performance.now();
        await assertRejects(
          () => loginInBrowser("WORK", "safari"),
          Error,
          "must be chrome",
        );
        assertEquals(performance.now() - t0 < 5000, true);
      },
    );
    const pid = (await read(`${home}/pid`)).trim();
    const alive =
      (await new Deno.Command("kill", { args: ["-0", pid], stderr: "null" })
        .output()).success;
    assertEquals(alive, false);
  });
});

Deno.test("the shell function quotes the profile name, and a commented-out rc line does not count", async () => {
  assertStringIncludes(HOOK, 'export AWS_PROFILE="$_awsenv_p"');
  await withHome(async ({ home, g }) => {
    const rc = `${home}/.zshrc`;
    await Deno.writeTextFile(rc, '# . "$HOME/.aws/awsenv.sh"\n');
    const r = await runSetup(g, { ...setupArgs, shell: true, rcFile: rc });
    assertEquals(r.changes.at(-1)!.action, "updated");
    assertEquals(
      (await read(rc)).split("\n").filter((l) =>
        l === '. "$HOME/.aws/awsenv.sh"'
      ).length,
      1,
    );
  });
});

Deno.test("method entry points: status, login and doctor", async () => {
  await withHome(async ({ home, g }) => {
    const writes: string[] = [];
    const ctx = {
      globalArgs: g,
      writeResource: (spec: string, name: string, data: unknown) => {
        writes.push(
          `${spec}/${name}/${(data as { state?: string }).state ?? ""}`,
        );
        return Promise.resolve({});
      },
    };
    await putToken(home, "WORK");
    await putToken(home, "LAB");
    await model.methods.status.execute({}, ctx);
    assertEquals(writes, ["session/WORK/valid", "session/LAB/valid"]);

    assertEquals(
      Object.keys(
        (model.methods.login.arguments as unknown as { shape: object }).shape,
      ),
      ["only"],
    );
    await assertRejects(
      () => model.methods.login.execute({ only: ["NOPE"] }, ctx),
      Error,
      "unknown session NOPE",
    );
    writes.length = 0;
    await model.methods.login.execute({ only: ["LAB"] }, ctx);
    assertEquals(writes, ["session/LAB/valid"]);

    await assertRejects(
      () => model.methods.doctor.execute({ strict: true }, ctx),
      Error,
      "doctor found problems: config",
    );
    await model.methods.doctor.execute({ strict: false }, ctx);
  });
});
