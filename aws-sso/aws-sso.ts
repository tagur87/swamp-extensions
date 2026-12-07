/**
 * AWS IAM Identity Center (SSO) setup, login and profile generation.
 *
 * Methods: `doctor`, `browserProfiles`, `setup`, `status`, `login`, `sync`.
 * Each SSO session logs in through the browser profile you choose for it, and `sync`
 * turns the accounts and roles a session can reach into AWS CLI profiles.
 *
 * Files it writes, all with a backup first and never silently:
 * - the AWS config file, only between `# BEGIN @tagur/aws-sso` and `# END @tagur/aws-sso`
 *   (written by `setup` for the session entries and by `sync` for the profiles);
 * - `~/.aws/awsenv.sh` and one line in your shell rc file, only when `setup` runs with `shell=true`.
 *
 * Supported on macOS and Linux. See README.md for the full list of files and commands.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";
import {
  Browser,
  browserCommand,
  BrowserProfiles,
  BROWSERS,
  listBrowserProfiles,
  loginInBrowser,
  validBrowser,
} from "./browsers.ts";
import {
  cleanName,
  Conf,
  conflicts,
  joinConfig,
  profileBlocks,
  profileFor,
  profileNames,
  profileSections,
  renderBlock,
  Row,
  sessionNames,
  splitConfig,
} from "./config.ts";

const HOOK_MARK =
  "# Written by the @tagur/aws-sso extension (setup with shell=true). Setup overwrites this file.";

const Name = z.string().regex(
  /^[A-Za-z0-9._@-]+$/,
  "use letters, digits and . _ @ -",
);

const GlobalArgs = z.object({
  startUrl: z.string().regex(
    /^https:\/\/\S+$/,
    "must start with https:// and contain no spaces",
  ).describe("IAM Identity Center start URL, https://...awsapps.com/start"),
  region: z.string().regex(
    /^[a-z]{2}(?:-[a-z]+)+-\d+$/,
    "must look like us-east-1",
  ).describe("Region of the IAM Identity Center instance"),
  sessions: z.array(z.object({
    name: Name.describe("Session name, one per identity"),
    browser: z.string().refine(
      validBrowser,
      "must be chrome:<profile>, chromium:, edge:, brave:, firefox:<profile>, default, or cmd:<command>",
    )
      .describe(
        "Browser for this session on this machine: chrome:<profile>, chromium:, edge:, brave:, firefox:<profile>, default, or cmd:<command>",
      ),
  })).min(1).refine(
    (a) => new Set(a.map((x) => x.name)).size === a.length,
    "session names must be unique",
  ),
  loginArgs: z.string().regex(/^[^\r\n]*$/).optional().describe(
    "Extra flags for aws sso login, e.g. --use-device-code",
  ),
  config: z.string().optional().describe(
    "AWS config file to manage. Default: $AWS_CONFIG_FILE, else ~/.aws/config",
  ),
  hook: z.string().default("~/.aws/awsenv.sh").describe(
    "Where setup writes the awsenv shell function (only with shell=true)",
  ),
});
type Args = z.infer<typeof GlobalArgs>;

const SessionState = z.object({
  session: z.string(),
  state: z.enum(["valid", "refreshed", "logged-in", "expired"]),
});

const Check = z.object({
  check: z.string(),
  ok: z.boolean(),
  detail: z.string(),
  fix: z.string().optional(),
});
const DoctorResult = z.object({ ok: z.boolean(), checks: z.array(Check) });

const SetupInput = z.object({
  shell: z.boolean().default(false).describe(
    "Also write the awsenv shell file and add one line to the shell rc file",
  ),
  force: z.boolean().default(false).describe(
    "Replace a shell file that setup did not write (a backup is kept)",
  ),
  rcFile: z.string().optional().describe(
    "Shell rc file to edit. Default: chosen from $SHELL.",
  ),
  dryRun: z.boolean().default(false).describe(
    "Report what would be written and write nothing",
  ),
});
type SetupArgs = z.infer<typeof SetupInput>;

const SetupResult = z.object({
  dryRun: z.boolean(),
  changes: z.array(
    z.object({
      what: z.string(),
      action: z.enum(["created", "updated", "unchanged", "skipped"]),
      backup: z.string().optional(),
    }),
  ),
  warnings: z.array(z.string()),
  doctor: DoctorResult,
});

const SyncResult = z.object({
  dryRun: z.boolean(),
  written: z.boolean(),
  before: z.number(),
  after: z.number(),
  added: z.array(z.string()),
  removed: z.array(z.string()),
  backup: z.string().optional(),
});

interface Ctx {
  globalArgs: Args;
  writeResource: (
    spec: string,
    name: string,
    data: unknown,
  ) => Promise<unknown>;
}

const expand = (p: string) =>
  p.replace(/^~(?=\/|$)/, Deno.env.get("HOME") ?? "");
const stamp = () => new Date().toISOString().replace(/\D/g, "").slice(0, 14);

/** The AWS config file this behavior manages: the `config` argument, else `$AWS_CONFIG_FILE`, else `~/.aws/config`. */
export function configPath(g: { config?: string }): string {
  return expand(g.config ?? Deno.env.get("AWS_CONFIG_FILE") ?? "~/.aws/config");
}

const conf = (g: Args): Conf => ({
  startUrl: g.startUrl,
  region: g.region,
  sessions: g.sessions.map((s) => s.name),
});
const browserOf = (g: Args, s: string) =>
  g.sessions.find((x) => x.name === s)?.browser;

async function sh(cmd: string[], env?: Record<string, string>) {
  // Runs the AWS CLI with fixed subcommands. Arguments are never passed through a shell.
  // swamp-quality-ignore deno-command
  const o = await new Deno.Command(cmd[0], {
    env,
    args: cmd.slice(1),
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).output();
  const dec = new TextDecoder();
  return {
    ok: o.success,
    out: dec.decode(o.stdout),
    err: dec.decode(o.stderr),
  };
}

async function sha1(s: string) {
  const d = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// The CLI names the token cache file after the SHA-1 of the session name.
async function tokenFile(
  s: string,
): Promise<{ accessToken?: string; expiresAt?: string }> {
  try {
    return JSON.parse(
      await Deno.readTextFile(
        `${Deno.env.get("HOME")}/.aws/sso/cache/${await sha1(s)}.json`,
      ),
    );
  } catch {
    return {};
  }
}

const token = async (s: string) => (await tokenFile(s)).accessToken ?? "";

/** True when the cached access token exists and has more than a minute left. Reads one file and makes no aws call. */
export async function valid(s: string, now = Date.now()): Promise<boolean> {
  const t = await tokenFile(s);
  return !!t.accessToken && Date.parse(t.expiresAt ?? "") - now > 60_000;
}

// Only a missing file is "no file". Any other failure (permissions, a directory) must stop the run,
// or an unreadable config would be treated as empty and replaced.
const readConfig = async (path: string): Promise<string | undefined> => {
  try {
    return await Deno.readTextFile(path);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw new Error(
      `cannot read ${path}: ${(e as Error).message}. Nothing was changed.`,
    );
  }
};

async function backupName(path: string): Promise<string> {
  const base = `${path}.bak-${stamp()}`;
  for (let i = 0;; i++) {
    const name = i ? `${base}-${i}` : base;
    if (!(await Deno.stat(name).catch(() => undefined))) return name;
  }
}

// Backs up the old file, then replaces it atomically, keeping its permissions.
// A config kept in a dotfiles repo is often a symlink: the write goes through it, so the link stays a link.
async function writeWithBackup(
  link: string,
  text: string,
  existing: string | undefined,
  defaultMode = 0o644,
): Promise<string | undefined> {
  const path = await Deno.realPath(link).catch(() => link);
  await Deno.mkdir(path.replace(/\/[^/]*$/, ""), { recursive: true });
  let backup: string | undefined;
  let mode = defaultMode;
  if (existing !== undefined) {
    backup = await backupName(link);
    await Deno.copyFile(path, backup);
    mode = ((await Deno.stat(path)).mode ?? defaultMode) & 0o777;
  }
  const tmp = `${path}.tmp-${Deno.pid}`;
  try {
    await Deno.writeTextFile(tmp, text, { mode });
    await Deno.chmod(tmp, mode);
    await Deno.rename(tmp, path);
  } catch (e) {
    await Deno.remove(tmp).catch(() => {});
    throw e;
  }
  return backup;
}

// ---- doctor ----

const awsMajor = (v: string) => Number(v.match(/aws-cli\/(\d+)/)?.[1] ?? 0);

/** Runs every setup check and returns one result per check, with one fix per failure. Changes nothing. */
export async function diagnose(g: Args): Promise<z.infer<typeof DoctorResult>> {
  const checks: z.infer<typeof Check>[] = [];
  const add = (check: string, ok: boolean, detail: string, fix?: string) =>
    checks.push({ check, ok, detail, ...(ok ? {} : { fix }) });

  const aws = await sh(["aws", "--version"]).catch(() => undefined);
  const awsOut = aws ? (aws.out || aws.err).trim() : "";
  add(
    "aws cli v2",
    !!aws?.ok && awsMajor(awsOut) >= 2,
    awsOut || "aws not found",
    "install AWS CLI v2 (https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)",
  );

  if (Deno.build.os !== "darwin" && Deno.build.os !== "linux") {
    add(
      "platform",
      false,
      `${Deno.build.os} is not supported`,
      "use macOS or Linux",
    );
  }

  for (const s of g.sessions) {
    try {
      await browserCommand(s.browser, "https://example.invalid");
      add(`browser ${s.name}`, true, `${s.name} -> ${s.browser}`);
    } catch (e) {
      add(
        `browser ${s.name}`,
        false,
        `${s.name} -> ${s.browser}: ${(e as Error).message}`,
        `change this session's browser in the behavior arguments; list profiles with the browserProfiles method`,
      );
    }
  }

  const path = configPath(g);
  try {
    const text = (await readConfig(path)) ?? "";
    splitConfig(text);
    const have = sessionNames(text);
    const missing = g.sessions.map((s) => s.name).filter((n) =>
      !have.includes(n)
    );
    add(
      "config",
      missing.length === 0,
      missing.length
        ? `${path} has no [sso-session ${missing.join("], [sso-session ")}]`
        : `${path}: session entries present`,
      "run the setup method. It writes them inside the managed block, after a backup.",
    );
  } catch (e) {
    add(
      "config",
      false,
      (e as Error).message,
      `fix the problem with ${path}, then run again`,
    );
  }
  return { ok: checks.every((x) => x.ok), checks };
}

// ---- setup ----

/** The `awsenv` shell function, written to the hook file by `setup` with `shell=true`. Plain POSIX sh. */
export const HOOK = `${HOOK_MARK}
# Source from ~/.bashrc or ~/.zshrc. Plain POSIX function syntax, so it works in bash and zsh.

# Must be a shell function: a script cannot set variables in the calling shell.
awsenv() {
  if [ "\${1:-}" = -u ]; then
    unset AWS_PROFILE AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN AWS_CREDENTIAL_EXPIRATION
    return 0
  fi
  _awsenv_p=\${1:-}
  if [ -z "$_awsenv_p" ]; then
    command -v fzf >/dev/null 2>&1 || { echo "usage: awsenv <profile> (install fzf for a picker)" >&2; unset _awsenv_p; return 1; }
    _awsenv_p=$(aws configure list-profiles | fzf)
  fi
  [ -n "$_awsenv_p" ] || { unset _awsenv_p; return 1; }
  # Capture first: eval of an empty string would hide a failed export.
  _awsenv_x=$(aws configure export-credentials --profile "$_awsenv_p" --format env) || { unset _awsenv_p _awsenv_x; return 1; }
  eval "$_awsenv_x"
  export AWS_PROFILE="$_awsenv_p"
  unset _awsenv_p _awsenv_x
}
`;

/** The rc file for a shell: `.zshrc` for zsh, `.bash_profile` (macOS) or `.bashrc` for bash, else undefined. */
export function rcFor(
  shell: string,
  os: string,
  home: string,
): string | undefined {
  if (shell.endsWith("/zsh")) return `${home}/.zshrc`;
  if (shell.endsWith("/bash")) {
    return `${home}/${os === "darwin" ? ".bash_profile" : ".bashrc"}`;
  }
}

type Change = z.infer<typeof SetupResult>["changes"][number];

/**
 * Writes the `[sso-session]` entries into the managed block of the config, and with `shell=true`
 * the awsenv file and one rc line. Every check runs before the first write, so a problem leaves nothing half done.
 * With `dryRun` nothing is written.
 */
export async function runSetup(
  g: Args,
  a: SetupArgs,
): Promise<z.infer<typeof SetupResult>> {
  const changes: Change[] = [];
  const warnings: string[] = [];
  const home = Deno.env.get("HOME") ?? "";
  const write = !a.dryRun;

  const path = configPath(g);
  const existing = await readConfig(path);
  const parts = splitConfig(existing ?? "");
  const clash = conflicts(parts, [], g.sessions.map((s) => s.name));
  if (clash.length) {
    throw new Error(
      `${path} already defines ${
        clash.join(", ")
      } outside the managed block. Rename or remove ${
        clash.length > 1 ? "them" : "it"
      }, or pick other session names.`,
    );
  }
  const next = joinConfig(
    parts,
    renderBlock(conf(g), parts.block ? profileSections(parts.block) : []),
  );

  const hook = expand(g.hook);
  const hookText = await readConfig(hook);
  if (
    a.shell && hookText !== undefined && hookText !== HOOK && !a.force &&
    !hookText.startsWith(HOOK_MARK)
  ) {
    throw new Error(
      `${g.hook} exists and was not written by setup. Review it, then run with force to replace it (a backup is kept).`,
    );
  }

  if (existing === next) changes.push({ what: path, action: "unchanged" });
  else {
    const backup = write
      ? await writeWithBackup(path, next, existing, 0o600)
      : undefined;
    changes.push({
      what: path,
      action: existing === undefined ? "created" : "updated",
      ...(backup ? { backup } : {}),
    });
  }

  if (a.shell) {
    if (hookText === HOOK) changes.push({ what: hook, action: "unchanged" });
    else {
      const backup = write
        ? await writeWithBackup(hook, HOOK, hookText)
        : undefined;
      changes.push({
        what: hook,
        action: hookText === undefined ? "created" : "updated",
        ...(backup ? { backup } : {}),
      });
    }
    const rc = a.rcFile
      ? expand(a.rcFile)
      : rcFor(Deno.env.get("SHELL") ?? "", Deno.build.os, home);
    const src = hook.startsWith(`${home}/`)
      ? `$HOME/${hook.slice(home.length + 1)}`
      : hook;
    const line = `. "${src}"`;
    if (!rc) {
      warnings.push(
        `unknown shell: add this line to your shell startup file: ${line}`,
      );
    } else {
      const text = (await readConfig(rc)) ?? "";
      if (text.split("\n").some((l) => l.trim() === line)) {
        changes.push({ what: rc, action: "unchanged" });
      } else {
        let backup: string | undefined;
        if (write) {
          if (text) {
            backup = await backupName(rc);
            await Deno.copyFile(rc, backup);
          }
          await Deno.writeTextFile(
            rc,
            `${text}${text && !text.endsWith("\n") ? "\n" : ""}\n${line}\n`,
          );
        }
        changes.push({
          what: rc,
          action: "updated",
          ...(backup ? { backup } : {}),
        });
        warnings.push(
          `reload your shell (. ${rc}) or open a new one: awsenv is undefined until then`,
        );
      }
    }
  }
  return { dryRun: a.dryRun, changes, warnings, doctor: await diagnose(g) };
}

// ---- sessions ----

// Using any profile makes the CLI refresh the access token from the refresh token.
async function quiet(
  g: Args,
  s: string,
): Promise<"valid" | "refreshed" | undefined> {
  if (await valid(s)) return "valid";
  const p = profileFor((await readConfig(configPath(g))) ?? "", s);
  if (
    p &&
    (await sh(["aws", "sts", "get-caller-identity", "--profile", p], {
      AWS_CONFIG_FILE: configPath(g),
    })).ok &&
    await valid(s)
  ) return "refreshed";
}

async function ensure(
  g: Args,
  s: string,
): Promise<"valid" | "refreshed" | "expired"> {
  return (await quiet(g, s)) ?? "expired";
}

/**
 * Makes every named session usable. Sessions that are valid or can refresh are left alone.
 * The rest log in at the same time, each in its own browser, and the call waits for all of them.
 * It never writes the AWS config, but it needs the `[sso-session]` entries that `setup` writes.
 */
export async function ensureAll(
  g: Args,
  names: string[],
): Promise<Record<string, z.infer<typeof SessionState>["state"]>> {
  const states: Record<string, z.infer<typeof SessionState>["state"]> = {};
  const todo: string[] = [];
  const checked = await Promise.all(names.map((s) => quiet(g, s)));
  names.forEach((s, i) => {
    const q = checked[i];
    if (q) states[s] = q;
    else todo.push(s);
  });
  if (todo.length) {
    const have = sessionNames((await readConfig(configPath(g))) ?? "");
    const missing = todo.filter((s) => !have.includes(s));
    if (missing.length) {
      throw new Error(
        `${configPath(g)} has no [sso-session ${
          missing.join("], [sso-session ")
        }]: run the setup method first`,
      );
    }
  }
  const multi = todo.length > 1;
  const results = await Promise.allSettled(todo.map(async (s) => {
    await loginInBrowser(
      s,
      browserOf(g, s)!,
      g.loginArgs,
      multi ? `[${s}] ` : "",
      configPath(g),
    );
    if (!(await valid(s))) {
      throw new Error(`login for ${s} did not produce a usable token`);
    }
  }));
  const failed = todo.flatMap((s, i) => {
    const r = results[i];
    if (r.status === "fulfilled") {
      states[s] = "logged-in";
      return [];
    }
    return [`${s}: ${(r.reason as Error).message}`];
  });
  if (failed.length) throw new Error(`login failed for ${failed.join("; ")}`);
  return states;
}

// ---- sync ----

/** Maps in order, running at most `limit` calls at a time. */
export async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (x: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

/** Role lookups running at once within one session. The SSO API throttles, so lower this if it does. */
export const FETCH_LIMIT = 6;

/** Lists every account and role a session can reach. */
export async function fetchRows(c: Conf, s: string): Promise<Row[]> {
  const t = await token(s);
  const aws = async (args: string[]) => {
    const r = await sh([
      "aws",
      "sso",
      ...args,
      "--region",
      c.region,
      "--access-token",
      t,
      "--output",
      "json",
    ]);
    if (!r.ok) {
      throw new Error(`aws sso ${args[0]} failed for ${s}: ${r.err.trim()}`);
    }
    return JSON.parse(r.out);
  };
  const accounts: { accountId: string; accountName: string }[] =
    (await aws(["list-accounts"])).accountList ?? [];
  const perAccount = await mapLimit(accounts, FETCH_LIMIT, async (a) => {
    const roles: { roleName: string }[] =
      (await aws(["list-account-roles", "--account-id", a.accountId]))
        .roleList ?? [];
    return roles.map((r): Row => ({
      session: s,
      accountId: a.accountId,
      account: cleanName(a.accountName),
      role: r.roleName,
    }));
  });
  const rows = perAccount.flat();
  if (!rows.length) throw new Error(`no accounts found for ${s}`);
  return rows;
}

/**
 * Rewrites the managed block of the AWS config with one profile per account and role.
 * Text outside the block is kept. Stops, writing nothing, when a name in the block is already defined outside it.
 */
export async function runSync(
  g: Args,
  a: { dryRun: boolean },
): Promise<z.infer<typeof SyncResult>> {
  const c = conf(g);
  const path = configPath(g);
  const perSession = await Promise.all(c.sessions.map(async (s) => {
    if ((await ensure(g, s)) === "expired") {
      throw new Error(
        `session ${s} needs a login: run the login method (or the @tagur/aws-sso-login workflow)`,
      );
    }
    return await fetchRows(c, s);
  }));
  const rows = perSession.flat();
  const key = (r: Row) =>
    [r.session, r.accountId, r.account, r.role].join("\t");
  rows.sort((x, y) => (key(x) < key(y) ? -1 : key(x) > key(y) ? 1 : 0));
  const profiles = profileBlocks(c, rows);
  const after = new Set(profileNames(profiles.join("\n")));
  // Read the file only now, after the slow lookups, so an edit made meanwhile is kept, not overwritten.
  const existing = await readConfig(path);
  const parts = splitConfig(existing ?? "");
  const clash = conflicts(parts, [...after], c.sessions);
  if (clash.length) {
    throw new Error(
      `${path} already defines ${clash.slice(0, 10).join(", ")}${
        clash.length > 10 ? ` and ${clash.length - 10} more` : ""
      } outside the managed block. Rename or remove them, then run sync again.`,
    );
  }
  const next = joinConfig(parts, renderBlock(c, profiles));
  const before = new Set(parts.block ? profileNames(parts.block) : []);
  const changed = next !== existing;
  const result: z.infer<typeof SyncResult> = {
    dryRun: a.dryRun,
    written: false,
    before: before.size,
    after: after.size,
    added: [...after].filter((n) => !before.has(n)),
    removed: [...before].filter((n) => !after.has(n)),
  };
  if (!a.dryRun && changed) {
    const backup = await writeWithBackup(path, next, existing, 0o600);
    if (backup) result.backup = backup;
    result.written = true;
  }
  return result;
}

const printChecks = (r: z.infer<typeof DoctorResult>) => {
  for (const x of r.checks) {
    console.log(
      `${x.ok ? "ok  " : "FAIL"} ${x.check}: ${x.detail}${
        x.fix ? `\n     fix: ${x.fix}` : ""
      }`,
    );
  }
};

/** The behavior type. Create one with `swamp behavior create @tagur/aws-sso aws-sso`. */
export const model = {
  type: "@tagur/aws-sso",
  version: "2026.12.07.1",
  globalArguments: GlobalArgs,
  resources: {
    session: {
      description: "Token state of one SSO session",
      schema: SessionState,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    setup: {
      description: "What the last setup wrote, skipped and backed up",
      schema: SetupResult,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    browserProfiles: {
      description:
        "Browser profiles found on this machine, one entry per browser",
      schema: BrowserProfiles,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    doctor: {
      description: "Result of the last setup check",
      schema: DoctorResult,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
    sync: {
      description: "Result of the last profile sync",
      schema: SyncResult,
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    doctor: {
      description:
        "Check the setup: aws v2, a working browser setting per session, and the session entries in the AWS config. Prints one fix per failure. Changes nothing.",
      arguments: z.object({
        strict: z.boolean().default(false).describe(
          "Fail the method when any check fails, so a workflow stops here",
        ),
      }),
      execute: async (a: { strict: boolean }, ctx: Ctx) => {
        const result = await diagnose(ctx.globalArgs);
        printChecks(result);
        const handle = await ctx.writeResource("doctor", "last", result);
        if (a.strict && !result.ok) {
          throw new Error(
            `doctor found problems: ${
              result.checks.filter((x) => !x.ok).map((x) => x.check).join(", ")
            }`,
          );
        }
        return { dataHandles: [handle] };
      },
    },
    browserProfiles: {
      description:
        "List the browser profiles on this machine. Use a profile's spec as a session's browser in the behavior arguments. Reads the browser's profile list and changes nothing.",
      arguments: z.object({ browser: z.enum(BROWSERS).default("chrome") }),
      execute: async (a: { browser: Browser }, ctx: Ctx) => {
        const result = await listBrowserProfiles(a.browser);
        for (const p of result.profiles) {
          console.log(
            `${p.spec}\t${p.name}${p.account ? `\t${p.account}` : ""}`,
          );
        }
        return {
          dataHandles: [
            await ctx.writeResource("browserProfiles", a.browser, result),
          ],
        };
      },
    },
    setup: {
      description:
        "Write the [sso-session] entries into the managed block of the AWS config (backup first). With shell=true, also write the awsenv shell file and add one line to the shell rc file. Idempotent. Use dryRun=true to see what it would write.",
      arguments: SetupInput,
      execute: async (a: SetupArgs, ctx: Ctx) => {
        const result = await runSetup(ctx.globalArgs, a);
        if (result.dryRun) console.log("dry run: nothing was written");
        for (const f of result.changes) {
          console.log(
            `${f.action.padEnd(9)} ${f.what}${
              f.backup ? ` (backup ${f.backup})` : ""
            }`,
          );
        }
        for (const w of result.warnings) console.log(`warning: ${w}`);
        printChecks(result.doctor);
        return {
          dataHandles: [await ctx.writeResource("setup", "last", result)],
        };
      },
    },
    status: {
      description:
        "Report whether each session has a usable token. Reads the cached token's expiry and refreshes from the refresh token when it can. Never opens a browser and never writes the AWS config.",
      arguments: z.object({}),
      execute: async (_a: unknown, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const names = g.sessions.map((s) => s.name);
        const states = await Promise.all(names.map((s) => ensure(g, s)));
        const handles = [];
        for (const [i, s] of names.entries()) {
          handles.push(
            await ctx.writeResource("session", s, {
              session: s,
              state: states[i],
            }),
          );
        }
        return { dataHandles: handles };
      },
    },
    login: {
      description:
        "Make every session usable: keep a valid token, refresh from a profile, else log in with the session's browser. Sessions that need a login log in at the same time, each in its own browser. Never writes the AWS config; run sync afterwards to create profiles.",
      arguments: z.object({
        only: z.array(z.string()).optional().describe(
          "Only these sessions. Default: all of them.",
        ),
      }),
      execute: async (a: { only?: string[] }, ctx: Ctx) => {
        const g = ctx.globalArgs;
        const all = g.sessions.map((s) => s.name);
        const names = a.only ?? all;
        for (const s of names) {
          if (!all.includes(s)) throw new Error(`unknown session ${s}`);
        }
        const states = await ensureAll(g, names);
        const handles = [];
        for (const s of names) {
          handles.push(
            await ctx.writeResource("session", s, {
              session: s,
              state: states[s],
            }),
          );
        }
        return { dataHandles: handles };
      },
    },
    sync: {
      description:
        "Rewrite the managed block of the AWS config with one profile per account and role each session can reach (backup first). Text outside the block is kept. Sessions, and the role lookups within one, run in parallel. Use dryRun=true to see the diff.",
      arguments: z.object({
        dryRun: z.boolean().default(false).describe(
          "Show the profile diff and write nothing",
        ),
      }),
      execute: async (a: { dryRun: boolean }, ctx: Ctx) => {
        const result = await runSync(ctx.globalArgs, a);
        return {
          dataHandles: [await ctx.writeResource("sync", "last", result)],
        };
      },
    },
  },
};
