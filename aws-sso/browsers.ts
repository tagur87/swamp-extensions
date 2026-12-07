/**
 * Everything about opening a browser for an SSO login, and listing browser profiles.
 *
 * To change how a login URL is opened, edit {@link browserCommand}. It is one pure function
 * from a session's browser setting and a URL to the command that opens it, and
 * `aws-sso_test.ts` shows how to test a change. Most needs are covered without editing
 * code by the `cmd:<command>` setting.
 *
 * Supported on macOS and Linux only.
 *
 * @module
 */
import { z } from "npm:zod@4.6.7";

/** Browsers whose profiles can be listed and opened with a profile argument. */
export const BROWSERS = [
  "chrome",
  "chromium",
  "edge",
  "brave",
  "firefox",
] as const;
/** One of {@link BROWSERS}. */
export type Browser = typeof BROWSERS[number];

/** Result of listing the profiles of one browser. */
export const BrowserProfiles = z.object({
  browser: z.enum(BROWSERS),
  profiles: z.array(z.object({
    spec: z.string().describe(
      "Value for a session's browser, e.g. chrome:Profile 3",
    ),
    name: z.string(),
    account: z.string().optional(),
  })),
});

const BROWSER_RE =
  /^(?:(?:chrome|chromium|edge|brave|firefox):\S.*|default|cmd:\S.*)$/;

/** True when a browser setting has a known form: `chrome:<profile>`, `chromium:`, `edge:`, `brave:`, `firefox:<profile>`, `default` or `cmd:<command>`. */
export function validBrowser(spec: string): boolean {
  return BROWSER_RE.test(spec) && !/[\r\n]/.test(spec);
}

const MAC_APP: Record<string, string> = {
  chrome: "Google Chrome",
  chromium: "Chromium",
  edge: "Microsoft Edge",
  brave: "Brave Browser",
  firefox: "Firefox",
};
const LINUX_BIN: Record<string, string[]> = {
  chrome: ["google-chrome", "google-chrome-stable", "chrome"],
  chromium: ["chromium", "chromium-browser"],
  edge: ["microsoft-edge", "microsoft-edge-stable"],
  brave: ["brave-browser", "brave"],
  firefox: ["firefox"],
};

/** True when an executable file with this name is in one of the PATH directories. */
export async function has(bin: string): Promise<boolean> {
  for (const dir of (Deno.env.get("PATH") ?? "").split(":")) {
    if (!dir) continue;
    try {
      const st = await Deno.stat(`${dir}/${bin}`);
      if (st.isFile && st.mode !== null && (st.mode & 0o111) !== 0) return true;
    } catch {
      // not in this directory
    }
  }
  return false;
}

/**
 * The command that opens `url` in the browser a session's setting names.
 * For `cmd:` settings, `{url}` is replaced by the URL, and the URL is also in the
 * `AWSSO_URL` environment variable. It is passed as data, never spliced into the command text.
 */
export async function browserCommand(
  spec: string,
  url: string,
  os: string = Deno.build.os,
  exists: (bin: string) => Promise<boolean> = has,
): Promise<{ cmd: string[]; env?: Record<string, string> }> {
  if (!validBrowser(spec)) {
    throw new Error(
      `browser ${
        JSON.stringify(spec)
      } must be chrome:<profile>, chromium:, edge:, brave:, firefox:<profile>, default, or cmd:<command>`,
    );
  }
  const i = spec.indexOf(":");
  const kind = i < 0 ? spec : spec.slice(0, i);
  const arg = i < 0 ? "" : spec.slice(i + 1).trim();
  if (kind === "cmd") {
    const line = arg.includes("{url}")
      ? arg.replaceAll("{url}", '"$AWSSO_URL"')
      : `${arg} "$AWSSO_URL"`;
    return { cmd: ["sh", "-c", line], env: { AWSSO_URL: url } };
  }
  if (os !== "darwin" && os !== "linux") {
    throw new Error(
      `opening a browser is supported on macOS and Linux only, not ${os}. Use cmd:<command>, or open the login URL yourself.`,
    );
  }
  if (kind === "default") {
    return { cmd: [os === "darwin" ? "open" : "xdg-open", url] };
  }
  const flag = arg
    ? (kind === "firefox" ? ["-P", arg] : [`--profile-directory=${arg}`])
    : [];
  if (os === "darwin") {
    return { cmd: ["open", "-na", MAC_APP[kind], "--args", ...flag, url] };
  }
  for (const b of LINUX_BIN[kind]) {
    if (await exists(b)) return { cmd: [b, ...flag, url] };
  }
  throw new Error(
    `${kind} not found in PATH (tried ${
      LINUX_BIN[kind].join(", ")
    }). Use cmd:<command> for a browser in another place.`,
  );
}

async function openBrowser(spec: string, url: string): Promise<void> {
  const { cmd, env } = await browserCommand(spec, url);
  // Opens the user's own browser. The command comes from browserCommand(), which only accepts the documented forms.
  // swamp-quality-ignore deno-command
  const p = new Deno.Command(cmd[0], {
    args: cmd.slice(1),
    env,
    stdin: "null",
    stdout: "null",
    stderr: "null",
  }).spawn();
  p.unref();
}

/**
 * Runs `aws sso login --no-browser`, opens the first URL it prints in the session's browser,
 * and waits for the CLI to finish. Output lines get `prefix`, so several logins can share a terminal.
 * `configFile` is passed to the CLI as `AWS_CONFIG_FILE`, so it reads the same file the extension manages.
 */
export async function loginInBrowser(
  session: string,
  spec: string,
  loginArgs = "",
  prefix = "",
  configFile?: string,
): Promise<void> {
  const args = [
    "sso",
    "login",
    "--sso-session",
    session,
    "--no-browser",
    ...loginArgs.split(/\s+/).filter(Boolean),
  ];
  // Runs the AWS CLI. The session name is validated by the behavior arguments, and loginArgs is split on whitespace, never passed through a shell.
  // swamp-quality-ignore deno-command
  const p = new Deno.Command("aws", {
    args,
    env: {
      PYTHONUNBUFFERED: "1",
      ...(configFile ? { AWS_CONFIG_FILE: configFile } : {}),
    },
    stdin: "null",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  let opened = false;
  let buf = "";
  const handle = async (line: string) => {
    console.log(`${prefix}${line}`);
    if (!opened && /^https:\/\/\S+$/.test(line.trim())) {
      opened = true;
      await openBrowser(spec, line.trim());
    }
  };
  try {
    for await (const chunk of p.stdout.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const l of lines) await handle(l);
    }
    if (buf) await handle(buf);
  } catch (e) {
    // The browser could not be opened. Do not leave the CLI waiting for a sign-in nobody can do.
    try {
      p.kill();
    } catch {
      // already gone
    }
    await p.status;
    throw e;
  }
  const status = await p.status;
  if (!status.success) {
    throw new Error(
      `aws sso login failed for ${session}${
        opened ? "" : " (it printed no login URL)"
      }`,
    );
  }
}

/** Where each browser keeps its profile list. Undefined on unsupported systems. */
export function browserDir(
  kind: Browser,
  os: string,
  home: string,
): string | undefined {
  const mac = `${home}/Library/Application Support`;
  const dirs: Record<string, Record<Browser, string>> = {
    darwin: {
      chrome: `${mac}/Google/Chrome`,
      chromium: `${mac}/Chromium`,
      edge: `${mac}/Microsoft Edge`,
      brave: `${mac}/BraveSoftware/Brave-Browser`,
      firefox: `${mac}/Firefox`,
    },
    linux: {
      chrome: `${home}/.config/google-chrome`,
      chromium: `${home}/.config/chromium`,
      edge: `${home}/.config/microsoft-edge`,
      brave: `${home}/.config/BraveSoftware/Brave-Browser`,
      firefox: `${home}/.mozilla/firefox`,
    },
  };
  return dirs[os]?.[kind];
}

/** Profiles listed in a Chromium-family `Local State` file. */
export function chromiumProfiles(
  kind: Browser,
  localState: string,
): z.infer<typeof BrowserProfiles>["profiles"] {
  const cache: Record<string, { name?: string; user_name?: string }> =
    JSON.parse(localState).profile?.info_cache ?? {};
  return Object.entries(cache).map(([dir, v]) => ({
    spec: `${kind}:${dir}`,
    name: v.name ?? dir,
    ...(v.user_name ? { account: v.user_name } : {}),
  }));
}

/** Profiles listed in a Firefox `profiles.ini` file. */
export function firefoxProfiles(
  ini: string,
): z.infer<typeof BrowserProfiles>["profiles"] {
  return [...ini.replace(/\r/g, "").matchAll(/^Name=(.+)$/gm)].map((m) => ({
    spec: `firefox:${m[1]}`,
    name: m[1],
  }));
}

/** Reads a browser's profile list from disk, with a plain error when it is missing or unreadable. */
export async function listBrowserProfiles(
  kind: Browser,
  home = Deno.env.get("HOME") ?? "",
): Promise<z.infer<typeof BrowserProfiles>> {
  const dir = browserDir(kind, Deno.build.os, home);
  if (!dir) {
    throw new Error(
      `listing ${kind} profiles is supported on macOS and Linux only, not ${Deno.build.os}. Write the session's browser by hand, or use cmd:<command>.`,
    );
  }
  const file = `${dir}/${kind === "firefox" ? "profiles.ini" : "Local State"}`;
  let text: string;
  try {
    text = await Deno.readTextFile(file);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      throw new Error(
        `no ${kind} profiles found: ${file} does not exist. Is ${kind} installed and started once?`,
      );
    }
    if (
      e instanceof Deno.errors.PermissionDenied ||
      /not permitted/i.test(String(e))
    ) {
      throw new Error(
        `cannot read ${file}: macOS privacy blocks it. Grant the terminal Full Disk Access and restart it, or read the directory from chrome://version ("Profile Path").`,
      );
    }
    throw e;
  }
  return {
    browser: kind,
    profiles: kind === "firefox"
      ? firefoxProfiles(text)
      : chromiumProfiles(kind, text),
  };
}
