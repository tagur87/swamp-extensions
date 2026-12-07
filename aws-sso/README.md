# @tagur/aws-sso

Set up, log in to and generate AWS CLI profiles for AWS IAM Identity Center
(SSO), with a different browser profile for each SSO session.

## What it is for

- You have one or more SSO identities, often on the same start URL. Each needs
  its own browser profile, or the browser reuses one sign-in for all of them.
- You want `aws sso login` to open the right profile by itself, for all
  identities at once.
- You want one AWS CLI profile per account and role, kept up to date by a
  command instead of by hand.

It replaces `aws configure sso` plus hand-edited profiles. It does not store
credentials. The AWS CLI keeps the tokens, as it always does.

Supported on **macOS and Linux only**. WSL and Windows are not supported. Needs
the AWS CLI v2.

## Quick start

Create a behavior. Its name must be `aws-sso`, because the bundled workflows
(`@tagur/aws-sso-onboard`, `@tagur/aws-sso-login`, `@tagur/aws-sso-sync`) refer
to it by that name.

```sh
swamp extension pull @tagur/aws-sso
swamp behavior create @tagur/aws-sso aws-sso \
  --global-arg startUrl=https://YOUR-ORG.awsapps.com/start \
  --global-arg region=us-east-1 \
  --global-arg 'sessions=[{"name":"WORK","browser":"chrome:Default"}]'
```

Find the profile names for your browser first if you do not know them:

```sh
swamp behavior run aws-sso browserProfiles --input browser=chrome
```

Then run the onboarding workflow. Stay at the computer: it opens a browser for
each session that needs a login, and you sign in.

```sh
swamp workflow run @tagur/aws-sso-onboard
```

Afterwards, `aws sts get-caller-identity --profile <Account>/<Role>` works, and
`swamp behavior run aws-sso status` shows each session as `valid`.

The behavior definition (`models/@tagur/aws-sso/aws-sso.yaml`) ends up like
this. Edit it any time.

```yaml
globalArguments:
  startUrl: https://YOUR-ORG.awsapps.com/start
  region: us-east-1
  sessions:
    - name: WORK
      browser: chrome:Default
    - name: LAB
      browser: chrome:Profile 3
```

## What it will do to your machine

Nothing here happens without you running the method that does it. Every write
to an existing file is preceded by a backup next to it, named
`<file>.bak-<timestamp>`.

### Files it writes

| File                                                         | Written by                  | What is written                                                                                                       |
| ------------------------------------------------------------ | --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| AWS config: `$AWS_CONFIG_FILE`, else `~/.aws/config`         | `setup`, `sync`             | Only the lines between `# BEGIN @tagur/aws-sso` and `# END @tagur/aws-sso`. Backed up first. Permissions are kept.   |
| `~/.aws/awsenv.sh`                                           | `setup` with `shell=true`   | The `awsenv` shell function. Backed up first if it exists.                                                            |
| Your shell rc file (`.zshrc`, `.bash_profile` or `.bashrc`)  | `setup` with `shell=true`   | One appended line: `. "$HOME/.aws/awsenv.sh"`. Backed up first. Skipped if the line is already there.                 |
| swamp data (in the repo's `.swamp/` folder)                  | every method                | The result of each run: session state, profile diff, setup report, doctor checks, browser profile lists.             |

Nothing else is written, apart from a short-lived `<file>.tmp-<pid>` next to
the file being replaced, which is removed even when the write fails. It never
touches `~/.aws/credentials`, and it never changes anything in your AWS config
outside the managed block.

Backups are never deleted for you. Each real change makes one, so clear old
`*.bak-*` files now and then.

If your config is a symlink (for example into a dotfiles repo), the write goes
through the link: the target file is updated and the link stays a link. The
backup is placed next to the link.

### Files it reads

| File                                                   | Read by                          | Why                                                                                       |
| ------------------------------------------------------ | -------------------------------- | ----------------------------------------------------------------------------------------- |
| AWS config                                             | all methods                      | To find the managed block, the session entries and an existing profile to refresh with.   |
| `~/.aws/sso/cache/<sha1 of session name>.json`         | `status`, `login`, `sync`        | To read the token's expiry. The AWS CLI writes this file during login, not this extension. |
| Chrome-family `Local State`, Firefox `profiles.ini`    | `browserProfiles`                | To list profile names. macOS may need Full Disk Access for the terminal.                  |
| Your shell rc file                                     | `setup` with `shell=true`        | To check whether the line is already there.                                               |

### Programs it runs

- `aws --version` (doctor).
- `aws sso login --sso-session <name> --no-browser` (login).
- `aws sts get-caller-identity --profile <profile>` (to refresh an expired
  access token from its refresh token, without a browser).
- `aws sso list-accounts` and `aws sso list-account-roles` (sync).
- Your browser: `open -na <app> --args --profile-directory=<dir> <url>` on
  macOS, the browser binary with the same flag on Linux, `open` or `xdg-open`
  for `default`, or your own command for `cmd:`.
- Nothing else. On Linux it looks for the browser binary on your `PATH` by itself.
- The `awsenv` function, once you load it, runs `aws configure list-profiles`
  and `aws configure export-credentials`.

All network traffic is the AWS CLI talking to AWS. The extension itself makes
no network calls.

### What each method does

| Method            | Opens a browser | Writes                                                  |
| ----------------- | --------------- | ------------------------------------------------------- |
| `doctor`          | no              | swamp data only. `strict=true` fails on any problem.    |
| `browserProfiles` | no              | swamp data only.                                        |
| `setup`           | no              | `[sso-session]` entries in the managed block. With `shell=true`, also `awsenv.sh` and one rc line. `dryRun=true` writes nothing. |
| `status`          | no              | swamp data only. Never writes the AWS config.           |
| `login`           | yes, if needed  | Tokens, through the AWS CLI. **Never writes the AWS config.** |
| `sync`            | no              | Profiles in the managed block. `dryRun=true` writes nothing. |

`login` and `sync` are separate on purpose. Logging in never changes your
profiles. The `@tagur/aws-sso-onboard` workflow runs `sync` once after the first
login, and after that you run `sync` yourself when accounts or roles change.

### The managed block

After `setup` and `sync`, your AWS config contains a block like this. Your own
content above and below it is untouched.

```ini
[default]
region = eu-west-1            # yours, untouched

# BEGIN @tagur/aws-sso (managed block: the sync method rewrites everything up to the END line)

[sso-session WORK]
sso_start_url = https://YOUR-ORG.awsapps.com/start
sso_region = us-east-1
sso_registration_scopes = sso:account:access

[profile Production/Admin]
sso_session = WORK
sso_account_id = 111111111111
sso_role_name = Admin
region = us-east-1
# END @tagur/aws-sso

[profile mine]                # yours, untouched
role_arn = arn:aws:iam::222222222222:role/example
```

- Do not edit between the markers. The next `sync` overwrites it.
- Profiles are named `<Account>/<Role>`. If the same account and role is
  reachable from two sessions, both are kept and told apart as
  `<Session>/<Account>/<Role>`. Spaces and odd characters in account names
  become `-`.
- If your config already defines a `[profile ...]` or `[sso-session ...]` with
  a name the block wants, `setup` and `sync` **stop and write nothing**, and
  list the clashing names. Two sections with one name make the AWS CLI behave
  unpredictably, so rename or remove yours.
- A config that has a `BEGIN` without its `END` (or the reverse) also stops
  the run.
- A config the extension cannot read (permissions, for example) stops the run
  and changes nothing. It is never treated as empty.
- If two accounts have names that clean up to the same text, those profiles get
  their account id appended, so no two sections share a name.
- `sync` reads your config again just before it writes, so an edit you make
  while it is looking up accounts is kept.
- A whole file written by the older `awsso` shell script (first line
  `# Generated by awsso`) is adopted as the block on the next `setup`.

## Methods

| Method            | Inputs                                                                       | Notes |
| ----------------- | ---------------------------------------------------------------------------- | ----- |
| `doctor`          | `strict` (fail on any problem)                                               | Checks `aws` v2, a valid browser setting for each session, and the session entries in the config. One fix is printed per failure. |
| `browserProfiles` | `browser`: `chrome`, `chromium`, `edge`, `brave` or `firefox`                | Prints each profile's setting, name and signed-in account. |
| `setup`           | `shell`, `force`, `rcFile`, `dryRun`                                         | `force` only replaces an `awsenv.sh` that setup did not write. |
| `status`          | none                                                                         | Reads the cached token expiry. Refreshes through an existing profile when it can. About half a second. |
| `login`           | `only` (default: all)                                                        | Valid sessions are skipped. The rest log in at the same time, each in its own browser. Needs the session entries from `setup`. |
| `sync`            | `dryRun`                                                                     | Sessions and role lookups run in parallel (6 at a time per session). |

Behavior arguments:

| Argument    | Required | Meaning                                                                                             |
| ----------- | -------- | --------------------------------------------------------------------------------------------------- |
| `startUrl`  | yes      | Your IAM Identity Center start URL.                                                                 |
| `region`    | yes      | The region of the Identity Center instance.                                                         |
| `sessions`  | yes      | List of `{name, browser}`. One entry per identity. Names use letters, digits and `. _ @ -`.         |
| `loginArgs` | no       | Extra flags for `aws sso login`, for example `--use-device-code`.                                   |
| `config`    | no       | The AWS config file to manage. Default: `$AWS_CONFIG_FILE`, else `~/.aws/config`.                   |
| `hook`      | no       | Where `setup shell=true` writes the `awsenv` function. Default: `~/.aws/awsenv.sh`.                |

The browser is part of the behavior definition, so it travels with the file.
If you keep that file in a repo that several machines share, give each machine
its own behavior definition, or keep the browser lines out of version control.
Browser profile names differ between machines.

## Choosing and adapting the browser

Each session's `browser` is one of:

| Setting                | Opens                                                          |
| ---------------------- | -------------------------------------------------------------- |
| `chrome:<profile dir>` | Chrome with `--profile-directory=<dir>`. Also `chromium:`, `edge:`, `brave:`. |
| `firefox:<profile>`    | Firefox with `-P <profile>`. Real profiles only, not containers. |
| `default`              | The system default browser (`open` or `xdg-open`).             |
| `cmd:<command>`        | Anything you like. See below.                                  |

`swamp behavior run aws-sso browserProfiles --input browser=chrome` lists the
settings to use.

### `cmd:` for any other browser or script

The login URL is substituted for `{url}`, and is also in the `AWSSO_URL`
environment variable. The URL is passed as data and is never pasted into the
command text. The command runs through `sh -c` each time a login needs it, so
only put commands there that you trust.

```yaml
sessions:
  - name: WORK
    browser: cmd:open -a Safari {url}
  - name: LAB
    browser: cmd:/home/me/bin/open-in-work-container "$AWSSO_URL"
  - name: OTHER
    browser: cmd:firefox --new-window {url}
```

### Changing the code instead

If `cmd:` is not enough, `browserCommand()` in `browsers.ts` is the one
function that decides what to run for a setting and a URL. It is pure and
tested, so a fork can add a browser by adding a branch and a test in
`aws-sso_test.ts`.

## Undoing it

- **AWS config:** copy a backup back, for example
  `cp ~/.aws/config.bak-20261207140530 ~/.aws/config`. Or delete the lines from
  `# BEGIN @tagur/aws-sso` to `# END @tagur/aws-sso`.
- **Shell function:** delete `~/.aws/awsenv.sh` and the line
  `. "$HOME/.aws/awsenv.sh"` from your rc file. Backups of both are next to
  them.
- **Tokens:** `aws sso logout` removes the cached tokens.
- **swamp data:** `swamp data` can list and delete the stored results.

## Limits and notes

- macOS and Linux only. WSL and Windows are not supported, and `doctor` says so.
- `status` trusts the cached token expiry. A token revoked on the server is not
  noticed until an AWS call fails.
- `sync` runs up to 6 role lookups at a time per session. If the SSO API
  throttles you, the AWS error is shown. Lower `FETCH_LIMIT` in `aws-sso.ts` in
  a fork.
- Firefox containers cannot be chosen from the command line, only profiles.
- Use one writer of the managed block per machine.
- `sync` and `status` pass the access token to the `aws` CLI as a command-line
  argument (`--access-token`), the only way that CLI accepts it. Other users on
  the same machine could see it in the process list for a fraction of a second
  per call. On a single-user machine this does not matter. On a shared one, do
  not run this extension.
- `login` waits as long as the AWS CLI waits for you to sign in (about ten
  minutes). If you close the browser, wait it out or press Ctrl-C.
- The login URL, which the AWS CLI prints, is shown in the output and may be
  kept in swamp's run logs. It is a one-time sign-in request, not a credential.
- The session lifetime is set by your administrator in IAM Identity Center
  (8 hours by default, up to 90 days). This extension cannot change it.

## Development

```sh
cd aws-sso
deno test --allow-read --allow-write --allow-env --allow-run aws-sso_test.ts
```

The tests use a temporary `HOME` and a fake `aws` program, so they touch
nothing on your machine and need no AWS account.

## License

MIT. See LICENSE.md.
