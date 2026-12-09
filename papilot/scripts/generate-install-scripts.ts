#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI script.
/**
 * Generates `scripts/install.sh` and `scripts/install.ps1` from `@papilot/branding`.
 *
 * Modes:
 *   node papilot/scripts/generate-install-scripts.ts          Regenerate both scripts in place.
 *   node papilot/scripts/generate-install-scripts.ts --check  Exit non-zero if either script drifted.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { PAPILOT_BRANDING } from "../branding/src/index.ts";
import type { AppBranding } from "../../packages/shared/src/branding.ts";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function installerScriptUrl(branding: AppBranding, fileName: "install.sh" | "install.ps1"): string {
  if (branding.urls.website === "https://papilot.ai") {
    return `https://papilot.ai/${fileName}`;
  }
  return `https://raw.githubusercontent.com/${branding.urls.desktopReleaseRepository}/main/scripts/${fileName}`;
}

export function renderInstallSh(branding: AppBranding): string {
  const name = branding.baseName;
  const cli = branding.cliCommand;
  const env = branding.envPrefix;
  const homeDirName = branding.defaultHomeDirName;
  const repo = branding.urls.desktopReleaseRepository;
  const downloadUrl = branding.urls.desktopDownload;
  const scriptUrl = installerScriptUrl(branding, "install.sh");
  const isDefaultT3 = branding.urls.website === "https://papilot.ai";
  const unsupportedOsHint =
    branding.urls.npmPackageName === null ? "use the desktop app" : "use the desktop app or npm";
  const missingArchive404Message =
    branding.urls.npmPackageName === null
      ? `${cli} \${version} has no release archive for \${platform}-\${arch}`
      : `${cli} \${version} has no release archive for \${platform}-\${arch}; releases before the self-contained CLI can only be installed with \\\`npm install -g ${branding.urls.npmPackageName}@\${version}\\\``;
  const bannerBlock = isDefaultT3
    ? [
        'if "$interactive"; then',
        "  printf '\\n%s' \"$bold\" >&2",
        "  printf '  %s\\n' '██████████ ████████ ' >&2",
        `  printf '  %s\\n' '    ███       ▄██▀       ${name}' >&2`,
        '  printf \'  %s%s     %sCLI installer%s\\n\' \'    ███       ████▄ \' "$reset" "$muted" "$reset$bold" >&2',
        "  printf '  %s\\n' '    ███    ▄     ███' >&2",
        "  printf '  %s\\n' '    ███    ███████▀ ' >&2",
        "  printf '%s\\n' \"$reset\" >&2",
        "fi",
      ].join("\n")
    : [
        'if "$interactive"; then',
        `  printf '\\n  %s${name}%s  %sCLI installer%s\\n\\n' "$bold" "$reset" "$muted" "$reset" >&2`,
        "fi",
      ].join("\n");

  return `#!/bin/sh
# Installs the ${name} CLI from a GitHub Release archive. Needs only sh, tar,
# sha256sum or shasum, and curl or wget; no Node, npm, or compiler.
# Generated from branding by papilot/scripts/generate-install-scripts.ts.
#
#   curl -fsSL ${scriptUrl} | sh
#
# Environment:
#   ${env}CHANNEL           release train to follow: stable, nightly, or preview
#                            (default: stable; preview is a maintainers' test train)
#   ${env}VERSION           exact version to install (overrides ${env}CHANNEL)
#   ${env}HOME              ${name} home directory (default: ~/${homeDirName})
#   ${env}INSTALL_BIN_DIR   where the \`${cli}\` command goes (default: ~/.local/bin)
#   ${env}RELEASE_BASE_URL  mirror for releases/download (default: GitHub)
#
# The archive is unpacked into \$${env}HOME/runtime/versions/<version>, the
# same layout \`${cli} service install\` uses, so the service reuses this download
# instead of fetching the release again.
set -eu

repo="${repo}"
base_url="\${${env}RELEASE_BASE_URL:-https://github.com/\${repo}/releases/download}"
app_home="\${${env}HOME:-\$HOME/${homeDirName}}"
case "$app_home" in
  /*) ;;
  *)
    # Preserve cwd's trailing newlines; trim only pwd's newline and the sentinel.
    app_cwd="$(pwd -P && printf .)"
    app_home="\${app_cwd%??}/$app_home"
    ;;
esac
bin_dir="\${${env}INSTALL_BIN_DIR:-\$HOME/.local/bin}"
# Trailing slashes would put \`//\` in the paths the ${cli} command guard compares.
while [ "\${app_home%/}" != "$app_home" ] && [ "$app_home" != / ]; do app_home="\${app_home%/}"; done
while [ "\${bin_dir%/}" != "$bin_dir" ] && [ "$bin_dir" != / ]; do bin_dir="\${bin_dir%/}"; done
# Absolute, so the PATH hint never adds a folder that changes with the working directory.
case "$bin_dir" in /*) ;; *) bin_dir="$PWD/$bin_dir" ;; esac

fail() {
  printf '\\n${cli} install: %s\\n' "$1" >&2
  exit 1
}

# ANSI stays on stderr, so \`curl ... | sh\` still gets progress.
interactive=false
if [ -t 2 ] && [ "\${TERM:-}" != dumb ]; then interactive=true; fi
reset= bold= muted= accent= green=
if "$interactive" && [ -z "\${NO_COLOR:-}" ]; then
  reset="$(printf '\\033[0m')"; bold="$(printf '\\033[1m')"
  muted="$(printf '\\033[2m')"; accent="$(printf '\\033[94m')"; green="$(printf '\\033[32m')"
fi
step() {
  if "$interactive"; then printf '\\r\\033[2K  %s%s%s' "$muted" "$1" "$reset" >&2
  else printf '  %s\\n' "$1" >&2; fi
}
${bannerBlock}
step "Finding your release..."

# Sleeps 1, 2, then 4 s before retrying a 408, 429, 5xx, or network error. Not curl
# --retry: older curl waits out any Retry-After, however long.
backoff() {
  case "$1" in 408 | 429) ;; 4??) return 1 ;; esac
  [ "$2" -lt 4 ] && sleep "$((1 << ($2 - 1)))"
}

# Exit 44 on a 404 so callers can tell "no such asset" from a network failure.
fetch() {
  if command -v curl >/dev/null 2>&1; then
    attempt=1
    while :; do
      code=0; status="$(curl -sSL -H "Accept: \${3:-*/*}" -w '%{http_code}' "$1" -o "$2")" || code=$?
      case "$code:$status" in 0:2??) break ;; esac
      backoff "$status" "$attempt" || break
      attempt=$((attempt + 1))
    done
    [ "$code" -eq 0 ] || return 1
    case "$status" in
      2??) return 0 ;;
      404) return 44 ;;
      *) printf 'GET %s returned HTTP %s\\n' "$1" "$status" >&2; return 1 ;;
    esac
  elif command -v wget >/dev/null 2>&1; then
    wget -q --server-response --header="Accept: \${3:-*/*}" "$1" -O "$2" 2>"$2.headers" && rm -f "$2.headers" && return 0
    if grep -q ' 404 ' "$2.headers" 2>/dev/null; then rm -f "$2.headers"; return 44; fi
    cat "$2.headers" >&2; rm -f "$2.headers"; return 1
  else
    fail "curl or wget is required"
  fi
}

mb() {
  tenths=$((($1 * 10 + 524288) / 1048576))
  printf '%s.%s' "$((tenths / 10))" "$((tenths % 10))"
}
download_start() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL -w '%{http_code}' -D "$2.headers" "$1" -o "$2" >"$2.status" 2>"$2.errors" &
  else
    wget -q --server-response "$1" -O "$2" 2>"$2.headers" &
  fi
  download_pid=$!
}
# Reaps the finished download, then restarts it if curl hit a transient error.
download_retry() {
  result=0; wait "$download_pid" || result=$?
  download_pid=
  [ "$result" -ne 0 ] && [ -f "$2.status" ] && backoff "$(cat "$2.status")" "$attempt" || return 1
  attempt=$((attempt + 1))
  download_start "$1" "$2"
}
# Poll the file written by the downloader; no progress-output parsing or extra request.
download() {
  if ! "$interactive"; then fetch "$1" "$2"; return; fi
  attempt=1
  download_start "$1" "$2"
  previous=-1
  cr="$(printf '\\r')"
  while kill -0 "$download_pid" 2>/dev/null || download_retry "$1" "$2"; do
    bytes=0; total=0
    if [ -f "$2" ]; then bytes="$(wc -c < "$2")"; fi
    if [ -f "$2.headers" ]; then
      while read -r key value; do
        case "$key" in
          HTTP/*) total=0 ;;
          [Cc]ontent-[Ll]ength:) total="\${value%"$cr"}" ;;
        esac
      done < "$2.headers"
    fi
    case "$total" in ''|*[!0-9]*) total=0 ;; esac
    if [ "$bytes" -ne "$previous" ]; then
      if [ "$total" -gt 0 ]; then
        percent=$((bytes * 100 / total)); [ "$percent" -le 100 ] || percent=100
        filled=$((percent * 32 / 100)); bar=; rest=; n=0
        while [ "$n" -lt 32 ]; do
          if [ "$n" -lt "$filled" ]; then bar="\${bar}■"; else rest="\${rest}·"; fi
          n=$((n + 1))
        done
        printf '\\r\\033[2K  %s%s%s%s%s %3d%%  %s%s / %s MB%s' "$accent" "$bar" "$reset$muted" "$rest" "$reset" "$percent" "$muted" "$(mb "$bytes")" "$(mb "$total")" "$reset" >&2
      else
        printf '\\r\\033[2K  %sDownloading%s  %s MB' "$muted" "$reset" "$(mb "$bytes")" >&2
      fi
      previous="$bytes"
    fi
    sleep 0.1
  done
  if [ "$result" -ne 0 ]; then
    printf '\\n' >&2
    if [ -f "$2.errors" ]; then cat "$2.errors" >&2; else cat "$2.headers" >&2; fi
    return "$result"
  fi
  size="$(mb "$(wc -c < "$2")")"
  printf '\\r\\033[2K  %s■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■■%s 100%%  %s%s / %s MB%s\\n' "$accent" "$reset" "$muted" "$size" "$size" "$reset" >&2
  rm -f "$2.headers" "$2.errors" "$2.status"
}

case "$(uname -s)" in
  Darwin) platform="darwin" ;;
  Linux) platform="linux" ;;
  *) fail "unsupported operating system $(uname -s); ${unsupportedOsHint}" ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) arch="arm64" ;;
  x86_64 | amd64) arch="x64" ;;
  *) fail "unsupported architecture $(uname -m)" ;;
esac
if [ "\${platform}-\${arch}" = darwin-x64 ]; then
  fail "there is no ${cli} CLI for Intel Macs. Install the desktop app from ${downloadUrl}, or run a server from source: https://github.com/\${repo}/blob/main/docs/user/install.md#intel-macs"
fi
command -v tar >/dev/null 2>&1 || fail "tar is required"
if command -v sha256sum >/dev/null 2>&1; then
  checksum() { sha256sum < "$1" | cut -d' ' -f1; }
elif command -v shasum >/dev/null 2>&1; then
  checksum() { shasum -a 256 < "$1" | cut -d' ' -f1; }
else
  fail "sha256sum or shasum is required"
fi

channel="\${${env}CHANNEL:-stable}"
version="\${${env}VERSION:-}"
if [ -z "$version" ]; then
  case "$channel" in
    stable) tag_pattern='v\\([0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*\\)' ;;
    nightly | preview) tag_pattern="v\\([0-9][^\\"]*-\${channel}\\.[0-9]*\\.[0-9]*\\)" ;;
    *) fail "${env}CHANNEL must be stable, nightly, or preview" ;;
  esac
  tmp_index="$(mktemp)"
  if [ "$channel" = stable ]; then
    # release.yml marks only plain stable releases latest. This is a github.com
    # page, so it is not cut off by a page of newer nightlies or the API quota.
    fetch "https://github.com/\${repo}/releases/latest" "$tmp_index" application/json
    version="$(sed -n "s/.*\\"tag_name\\": *\\"\${tag_pattern}\\".*/\\1/p" "$tmp_index" | head -n 1)"
  else
    page=1
    while [ -z "$version" ] && [ "$page" -le 10 ]; do
      fetch "https://api.github.com/repos/\${repo}/releases?per_page=100&page=\${page}" "$tmp_index"
      version="$(sed -n "s/.*\\"tag_name\\": *\\"\${tag_pattern}\\".*/\\1/p" "$tmp_index" | head -n 1)"
      grep -q '"tag_name"' "$tmp_index" || break
      page=$((page + 1))
    done
  fi
  rm -f "$tmp_index"
  [ -n "$version" ] || fail "could not find a \${channel} release; set ${env}VERSION"
fi
case "$version" in
  *-preview.*)
    printf '%s\\n' \\
      "${cli} \${version} is a preview build." \\
      "  Preview builds are cut by maintainers from unreleased branches to exercise the release" \\
      "  pipeline. They can be broken, receive no fixes, and are never offered as updates." \\
      "  Set ${env}CHANNEL=stable (the default) for a supported build." >&2
    if [ "$channel" != "preview" ] && [ -z "\${${env}VERSION:-}" ]; then
      fail "refusing a preview build that was not explicitly requested"
    fi
    ;;
esac

stem="${cli}-\${version}-\${platform}-\${arch}"
archive="\${stem}.tar.gz"
versions_dir="\${app_home}/runtime/versions"
target_dir="\${versions_dir}/\${version}"

if [ -f "\${target_dir}/.install-complete" ] && [ "$(cat "\${target_dir}/.install-complete")" = "$version" ]; then
  step "Version \${version} is already downloaded."
else
  mkdir -p "$versions_dir"
  staging="$(mktemp -d "\${versions_dir}/.staging-XXXXXX")"
  download_pid=
  trap '[ -z "$download_pid" ] || { kill "$download_pid" 2>/dev/null || true; wait "$download_pid" 2>/dev/null || true; }; rm -rf "$staging"' EXIT
  trap 'printf "\\n" >&2; exit 130' INT
  trap 'printf "\\n" >&2; exit 143' TERM

  if "$interactive"; then printf '\\r\\033[2K' >&2; fi
  printf '  %sInstalling%s ${name} %s%s%s\\n\\n' "$muted" "$reset" "$bold" "$version" "$reset" >&2
  step "Downloading..."
  fetch_status=0
  fetch "\${base_url}/v\${version}/SHA256SUMS" "\${staging}/SHA256SUMS" || fetch_status=$?
  if [ "$fetch_status" -eq 44 ]; then
    fail "${missingArchive404Message}"
  elif [ "$fetch_status" -ne 0 ]; then
    fail "could not download the release checksums"
  fi
  expected="$(grep " \\*\\{0,1\\}\${archive}\\$" "\${staging}/SHA256SUMS" | cut -d' ' -f1)"
  [ -n "$expected" ] || fail "${cli} \${version} has no release archive for \${platform}-\${arch}"
  download "\${base_url}/v\${version}/\${archive}" "\${staging}/\${archive}" || fail "could not download \${archive}"

  step "Verifying the download..."
  actual="$(checksum "\${staging}/\${archive}")"
  [ "$actual" = "$expected" ] || fail "checksum mismatch for \${archive}"

  step "Extracting ${name}..."
  tar -xzf "\${staging}/\${archive}" -C "$staging" --strip-components=1
  rm -f "\${staging}/\${archive}" "\${staging}/SHA256SUMS"
  "\${staging}/${cli}" --version >/dev/null || fail "the downloaded executable does not run"
  printf '%s\\n' "$version" > "\${staging}/.install-complete"

  rm -rf "$target_dir"
  mv "$staging" "$target_dir"
  # When a concurrent install published first, mv moved this copy inside it; keep only theirs.
  rm -rf "\${target_dir}/\${staging##*/}"
  trap - EXIT
fi

step "Setting up the ${cli} command..."
mkdir -p "$bin_dir"
# Exec by absolute path: through a symlink, argv0 is the link, and the Cursor SDK looks for its
# helpers beside it. ${cli} update and ${cli} install write the same script.
nl='
'
launcher_head="#!/bin/sh\${nl}exec '"
launcher_tail="' \\"\\$@\\"\${nl}"
# The x keeps a trailing newline in the path through command substitution.
launcher_script() {
  quoted="$(printf '%sx' "$1" | sed "s/'/'\\\\\\\\''/g")"
  printf '%s%s%s' "$launcher_head" "\${quoted%x}" "$launcher_tail"
}
# The executable an unedited launcher script at $1 runs; a user's own wrapper prints nothing.
script_cli() {
  [ -f "$1" ] && [ ! -L "$1" ] && [ "$(wc -c < "$1")" -le 4096 ] || return 0
  contents="$(cat "$1"; printf x)"
  contents="\${contents%x}"
  case "$contents" in "$launcher_head"*"$launcher_tail") ;; *) return 0 ;; esac
  quoted="\${contents#"$launcher_head"}"
  unquoted="$(printf '%sx' "\${quoted%"$launcher_tail"}" | sed "s/'\\\\\\\\''/'/g")"
  unquoted="\${unquoted%x}"
  [ -n "$unquoted" ] && [ "$(launcher_script "$unquoted"; printf x)" = "\${contents}x" ] && printf '%s' "$unquoted"
  return 0
}
# Replace only this home's own ${cli} launchers: into its versions, or the desktop app's launcher.
# Anything else (a user's script, a copied binary) belongs to someone else.
# Exactly <versions>/<version>/${cli} ($1 under $2), never another program inside a version.
version_cli() {
  case "$1" in "$2"/*) ;; *) return 1 ;; esac
  case "\${1#"$2"/}" in */*/*) return 1 ;; */${cli}) return 0 ;; *) return 1 ;; esac
}
# Resolve the deepest existing ancestor of $1 with cd -P and re-attach any uncreated tail
# (such as a pruned version folder), rejecting . or .. segments in the uncreated tail.
canonical_path() {
  p="$1"
  tail=""
  while [ -n "$p" ] && [ ! -d "$p" ]; do
    while [ "$p" != "/" ] && [ "\${p%/}" != "$p" ]; do p="\${p%/}"; done
    [ -d "$p" ] && break
    base="\${p##*/}"
    case "$base" in
      "" | . | ..) return 1 ;;
    esac
    parent="\${p%/*}"
    [ "$parent" != "$p" ] || return 1
    p="\${parent:-/}"
    tail="\${base}\${tail:+/\$tail}"
  done
  [ -n "$p" ] && [ -d "$p" ] || return 1
  real_p="$(CDPATH='' cd -P -- "$p" 2>/dev/null && pwd)" || return 1
  if [ -z "$tail" ]; then
    printf '%s' "$real_p"
  elif [ "$real_p" = "/" ]; then
    printf '/%s' "$tail"
  else
    printf '%s/%s' "$real_p" "$tail"
  fi
}
slot_empty=true
if [ -e "\${bin_dir}/${cli}" ] || [ -L "\${bin_dir}/${cli}" ]; then
  slot_empty=false
  owned=false
  real_app_home="$(CDPATH='' cd -P -- "$app_home" && pwd)"
  real_versions_dir="$(CDPATH='' cd -P -- "$versions_dir" && pwd)"
  if [ -L "\${bin_dir}/${cli}" ]; then
    existing="$(readlink "\${bin_dir}/${cli}" 2>/dev/null || true)"
    case "$existing" in /*) ;; *) existing="\${bin_dir}/\${existing}" ;; esac
  else
    existing="$(script_cli "\${bin_dir}/${cli}")"
  fi
  if [ -n "$existing" ]; then
    # Through a symlinked ${name} home or temp root (for example macOS /var -> /private/var),
    # canonicalize both sides so pruned version links and desktop launchers still match.
    real_existing="$(canonical_path "$existing" 2>/dev/null || true)"
    # The text alone counts only without . or .. segments (a pruned version leaves a dangling path).
    case "$existing" in
      */./* | */../* | */. | */..) ;;
      *)
        if version_cli "$existing" "$versions_dir" || version_cli "$existing" "$real_versions_dir" ||
          [ "$existing" = "\${app_home}/bin/${cli}" ]; then owned=true; fi
        ;;
    esac
    if [ -n "$real_existing" ]; then
      if version_cli "$real_existing" "$real_versions_dir" ||
        [ "$real_existing" = "\${real_app_home}/bin/${cli}" ]; then owned=true; fi
    fi
  fi
  "$owned" || fail "another ${cli} is already at \${bin_dir}/${cli}. Remove it and run this again, or run \${target_dir}/${cli} directly."
fi
launcher_tmp="$(mktemp "\${bin_dir}/.${cli}.XXXXXX")"
trap 'rm -f "$launcher_tmp"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
launcher_script "\${target_dir}/${cli}" > "$launcher_tmp"
chmod 755 "$launcher_tmp"
# An empty spot is hard-linked without -f, so a file that appears after the check above is kept.
if "$slot_empty"; then
  ln "$launcher_tmp" "\${bin_dir}/${cli}" || fail "could not write \${bin_dir}/${cli}; something else was created there."
else
  # Known race, accepted: a file written here after the ownership check above is overwritten.
  # mv replaces a legacy symlink rather than writing through it.
  mv -f "$launcher_tmp" "\${bin_dir}/${cli}"
fi
rm -f "$launcher_tmp"
trap - EXIT
# Pruning keeps what this launcher points at; a background service cannot see bin_dir otherwise.
launcher="$(CDPATH='' cd -P -- "$bin_dir" && pwd)/${cli}"
launchers="\${app_home}/runtime/launchers"
grep -qxF "$launcher" "$launchers" 2>/dev/null || printf '%s\\n' "$launcher" >> "$launchers"
if "$interactive"; then printf '\\r\\033[2K' >&2; fi
printf '  %sInstalled ${name} %s%s\\n\\n' "$green" "$version" "$reset" >&2
# The folder a shell reads its startup file from: $1 when set and safe to paste, else $2 when
# unset. A set but unsafe folder prints nothing, since the default would never be read.
read_from() {
  case "$1" in
    "") printf '%s' "$2" ;;
    /*) case "$1" in *[!A-Za-z0-9_./-]*) ;; *) printf '%s' "$1" ;; esac ;;
  esac
}
# A command to paste for zsh, Linux bash, or fish, like \`${cli} install\` prints. macOS bash reads only
# one of several startup files, so no single file is safe to change there.
path_command=
path_rest="$bin_dir"
path_prefix=
real_home="$(CDPATH='' cd -P -- "$HOME" 2>/dev/null && pwd || true)"
real_bin_dir="$(CDPATH='' cd -P -- "$bin_dir" 2>/dev/null && pwd || true)"
case "$bin_dir" in
  "$HOME"/*) path_rest="\${bin_dir#"$HOME"}" path_prefix='$HOME' ;;
  *)
    if [ -n "$real_home" ] && [ -n "$real_bin_dir" ]; then
      case "$real_bin_dir" in "$real_home"/*) path_rest="\${real_bin_dir#"$real_home"}" path_prefix='$HOME' ;; esac
    fi
    ;;
esac
case "$path_rest" in *[!A-Za-z0-9_./-]*) path_rest= ;; esac
if [ -n "$path_rest" ]; then
  # Last on PATH, so it never shadows another ${cli}.
  path_line="export PATH=\\"\\$PATH:\${path_prefix}\${path_rest}\\""
  shell_name="\${SHELL:-}"
  case "\${shell_name##*/}" in
    zsh)
      # zsh reads .zshrc from ZDOTDIR when it is set; ~/.zshrc would never be read then.
      zsh_dir="$(read_from "\${ZDOTDIR:-}" '~')"
      [ -z "$zsh_dir" ] || path_command="printf '\\\\n%s\\\\n' '\${path_line}' >> \${zsh_dir}/.zshrc" ;;
    bash) [ "$platform" = darwin ] || path_command="printf '\\\\n%s\\\\n' '\${path_line}' >> ~/.bashrc" ;;
    fish)
      # --path changes $PATH itself; fish_user_paths would go ahead of the system folders.
      config_dir="$(read_from "\${XDG_CONFIG_HOME:-}" '~/.config')"
      fish_dir="\${config_dir}/fish"
      [ -z "$config_dir" ] || path_command="mkdir -p \${fish_dir} && printf '\\\\n%s\\\\n' 'fish_add_path --append --path \${path_prefix}\${path_rest}' >> \${fish_dir}/config.fish" ;;
  esac
fi
# A ${cli} earlier on PATH runs instead; the PATH command adds this folder last.
# A PATH entry with a trailing slash gives \`dir//${cli}\`.
first_cli="$(command -v ${cli} 2>/dev/null | tr -s / || true)"
case "$first_cli" in "" | "\${bin_dir}/${cli}" | "\${real_bin_dir}/${cli}") first_cli= ;; esac
if [ -n "$first_cli" ] && [ -n "$real_bin_dir" ]; then
  real_first_cli="$(canonical_path "$first_cli" 2>/dev/null || true)"
  [ "$real_first_cli" != "\${real_bin_dir}/${cli}" ] || first_cli=
fi
if [ -n "$first_cli" ]; then
  shown="$(printf '%sx' "\${bin_dir}/${cli}" | sed "s/'/'\\\\\\\\''/g")"
  printf "  Another ${cli} at %s runs first, so run %s'%s'%s to use this one.\\\\n\\\\n" "$first_cli" "$bold" "\${shown%x}" "$reset"
else
  case ":\${PATH}:" in
    *":\${bin_dir}:"* | *":\${bin_dir}/:"*) printf '  Run %s${cli}%s to use ${name} here, or %s${cli} up%s to use it from your other devices.\\n\\n' "$bold" "$reset" "$bold" "$reset" ;;
    *)
      if [ -n "$path_command" ]; then
        printf '  %s is not on your PATH yet. Add it with:\\n\\n    %s\\n\\n  Then open a new terminal and run %s${cli}%s.\\n\\n' "$bin_dir" "$path_command" "$bold" "$reset"
      else
        printf '  Add %s to your PATH, then run %s${cli}%s.\\n\\n' "$bin_dir" "$bold" "$reset"
      fi
      ;;
  esac
fi
`;
}

export function renderInstallPs1(branding: AppBranding): string {
  const name = branding.baseName;
  const cli = branding.cliCommand;
  const env = branding.envPrefix;
  const homeDirName = branding.defaultHomeDirName;
  const repo = branding.urls.desktopReleaseRepository;
  const scriptUrl = installerScriptUrl(branding, "install.ps1");
  const isDefaultT3 = branding.urls.website === "https://papilot.ai";
  const cliExeRegex = escapeRegExp(`${cli}.exe`);
  const missingArchive404Message =
    branding.urls.npmPackageName === null
      ? `${cli} $version has no release archive for win32-$arch`
      : `${cli} $version has no release archive for win32-$arch; releases before the self-contained CLI can only be installed with 'npm install -g ${branding.urls.npmPackageName}@$version'`;
  const bannerBlock = isDefaultT3
    ? [
        "if ($interactive) {",
        "  # Block characters are constructed so this file also loads correctly in PowerShell 5.1.",
        "  $mark = @(",
        '    "########## ######## ",',
        '    "    ###       _##^  ",',
        '    "    ###       ####_ ",',
        '    "    ###    _     ###",',
        '    "    ###    #######^ "',
        "  )",
        "  [Console]::Error.WriteLine()",
        "  for ($i = 0; $i -lt $mark.Length; $i++) {",
        "    $row = $mark[$i].Replace('#', [char]0x2588).Replace('^', [char]0x2580).Replace('_', [char]0x2584)",
        `    $label = if ($i -eq 1) { "     \${bold}${name}$reset" } elseif ($i -eq 2) { "     \${muted}CLI installer$reset" } else { "" }`,
        '    [Console]::Error.WriteLine("  $bold$row$reset$label")',
        "  }",
        "  [Console]::Error.WriteLine()",
        "}",
      ].join("\n")
    : [
        "if ($interactive) {",
        "  [Console]::Error.WriteLine()",
        `  [Console]::Error.WriteLine("  \${bold}${name}$reset  \${muted}CLI installer$reset")`,
        "  [Console]::Error.WriteLine()",
        "}",
      ].join("\n");

  return `# Installs the ${name} CLI from a GitHub Release archive on Windows. Needs
# only PowerShell 5.1+; no Node, npm, or compiler.
# Generated from branding by papilot/scripts/generate-install-scripts.ts.
#
#   irm ${scriptUrl} | iex
#
# Environment:
#   ${env}CHANNEL           release train to follow: stable, nightly, or preview
#                            (default: stable; preview is a maintainers' test train)
#   ${env}VERSION           exact version to install (overrides ${env}CHANNEL)
#   ${env}HOME              ${name} home directory (default: ~\\${homeDirName})
#   ${env}INSTALL_BIN_DIR   where ${cli}.exe is linked (default: ~\\.local\\bin)
#   ${env}RELEASE_BASE_URL  mirror for releases/download (default: GitHub)
#
# The archive is unpacked into $${env}HOME\\runtime\\versions\\<version>, the
# same layout \`${cli} service install\` uses, so the service reuses this download.
$ErrorActionPreference = "Stop"
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$repo = "${repo}"
$baseUrl = if ($env:${env}RELEASE_BASE_URL) { $env:${env}RELEASE_BASE_URL.TrimEnd("/") } else { "https://github.com/$repo/releases/download" }
$appHome = if ($env:${env}HOME) { $env:${env}HOME } else { Join-Path $HOME "${homeDirName}" }
$binDir = if ($env:${env}INSTALL_BIN_DIR) { $env:${env}INSTALL_BIN_DIR } else { Join-Path $HOME ".local\\bin" }
# Absolute, so PATH never gets a folder that changes with the working directory.
$binDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($binDir)

function Fail([string] $message) {
  Write-Error "${cli} install: $message"
  exit 1
}

$terminal = -not [Console]::IsErrorRedirected -and $env:TERM -ne "dumb"
$interactive = $terminal -and $Host.UI.SupportsVirtualTerminal
if ($interactive) {
  # Legacy code pages may support ANSI escapes but not the logo or bar glyphs.
  $glyphs = -join [char[]](0x2588, 0x2580, 0x2584, 0x25A0, 0x00B7)
  $encoding = [Console]::Error.Encoding
  $interactive = $encoding.GetString($encoding.GetBytes($glyphs)) -eq $glyphs
}
$esc = [char]27
$reset = $bold = $muted = $accent = $green = ""
if ($interactive -and -not $env:NO_COLOR) {
  $reset = "$esc[0m"; $bold = "$esc[1m"; $muted = "$esc[2m"
  $accent = "$esc[94m"; $green = "$esc[32m"
}
function Step([string] $message) {
  if ($interactive) { [Console]::Error.Write("\`r$esc[2K  $muted$message$reset") }
  else { [Console]::Error.WriteLine("  $message") }
}
function Draw-Download([long] $bytes, [long] $total) {
  if (-not $interactive) { return }
  $columns = [Console]::WindowWidth
  if ($columns -le 0) { $columns = 80 }
  if ($total -gt 0 -and $columns -ge 9) {
    $percent = [Math]::Min(100, [Math]::Floor($bytes * 100.0 / $total))
    $width = [Math]::Min(32, $columns - 8)
    $filled = [int][Math]::Floor($percent * $width / 100)
    $bar = ([string][char]0x25A0) * $filled
    $rest = ([string][char]0x00B7) * ($width - $filled)
    $sizes = ("  {0:F1} / {1:F1} MB" -f ($bytes / 1MB), ($total / 1MB))
    if ($width + 7 + $sizes.Length -ge $columns) { $sizes = "" }
    [Console]::Error.Write(("\`r$esc[2K  $accent$bar$reset$muted$rest$reset {0,3}%" -f $percent) + "$muted$sizes$reset")
  } else {
    $line = if ($columns -ge 32) { "  Downloading  {0:F1} MB" -f ($bytes / 1MB) } else { "  {0:F1} MB" -f ($bytes / 1MB) }
    [Console]::Error.Write("\`r$esc[2K" + $line.Substring(0, [Math]::Min($line.Length, $columns - 1)))
  }
}
# Waits 1, 2, then 4 s before retrying a 408, 429, 5xx, or network error (status 0).
# Retry-After is ignored so a throttled GitHub cannot stall the install for minutes.
function Wait-Retry([int] $status, [int] $attempt) {
  if ($attempt -ge 4 -or ($status -ge 400 -and $status -lt 500 -and $status -ne 408 -and $status -ne 429)) { return $false }
  Start-Sleep -Seconds ([Math]::Pow(2, $attempt - 1))
  return $true
}
function Invoke-Retrying([scriptblock] $request) {
  for ($attempt = 1; ; $attempt++) {
    try { return & $request }
    catch { if (-not (Wait-Retry ([int]$_.Exception.Response.StatusCode) $attempt)) { throw } }
  }
}
function Fetch([string] $uri, [string] $destination, [switch] $progress) {
  if (-not $progress -or -not $interactive) {
    $ProgressPreference = if ($progress -and $terminal) { "Continue" } else { "SilentlyContinue" }
    Invoke-Retrying { Invoke-WebRequest -Uri $uri -OutFile $destination -UseBasicParsing }
    return
  }
  Add-Type -AssemblyName System.Net.Http
  $client = New-Object System.Net.Http.HttpClient
  $response = $source = $file = $null
  try {
    for ($attempt = 1; ; $attempt++) {
      try { $response = $client.GetAsync($uri, [System.Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult() }
      catch { if (Wait-Retry 0 $attempt) { continue } throw }
      if ($response.IsSuccessStatusCode -or -not (Wait-Retry ([int]$response.StatusCode) $attempt)) { break }
      $response.Dispose()
    }
    $response.EnsureSuccessStatusCode() | Out-Null
    $source = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $file = [IO.File]::Create($destination)
    $buffer = New-Object byte[] 65536
    $bytes = 0L
    $clock = [Diagnostics.Stopwatch]::StartNew()
    Draw-Download 0 $response.Content.Headers.ContentLength
    while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
      $file.Write($buffer, 0, $count)
      $bytes += $count
      if ($clock.ElapsedMilliseconds -ge 100) {
        Draw-Download $bytes $response.Content.Headers.ContentLength
        $clock.Restart()
      }
    }
    Draw-Download $bytes $bytes
    [Console]::Error.WriteLine()
  } finally {
    if ($file) { $file.Dispose() }
    if ($source) { $source.Dispose() }
    if ($response) { $response.Dispose() }
    $client.Dispose()
  }
}
${bannerBlock}
Step "Finding your release..."

# PROCESSOR_ARCHITEW6432 bypasses WOW64 emulation; 5.1 hosts can lack RuntimeInformation's required .NET version.
$rawArch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$arch = switch ($rawArch) {
  "AMD64" { "x64" }
  "ARM64" { "arm64" }
  default { Fail "unsupported architecture $rawArch" }
}

$channel = if ($env:${env}CHANNEL) { $env:${env}CHANNEL } else { "stable" }
$version = $env:${env}VERSION
if (-not $version) {
  $tagPattern = switch ($channel) {
    "stable" { '^v\\d+\\.\\d+\\.\\d+$' }
    "nightly" { '^v\\d+\\.\\d+\\.\\d+-nightly\\.\\d+\\.\\d+$' }
    "preview" { '^v\\d+\\.\\d+\\.\\d+-preview\\.\\d+\\.\\d+$' }
    default { Fail "${env}CHANNEL must be stable, nightly, or preview" }
  }
  if ($channel -eq "stable") {
    # release.yml marks only plain stable releases latest. This is a github.com
    # page, so it is not cut off by a page of newer nightlies or the API quota.
    $release = Invoke-Retrying { Invoke-RestMethod -Uri "https://github.com/$repo/releases/latest" -Headers @{ "User-Agent" = "${cli}-install"; "Accept" = "application/json" } }
    $tag = ($release | Where-Object { $_.tag_name -match $tagPattern }).tag_name
  } else {
    $tag = $null
    for ($page = 1; -not $tag -and $page -le 10; $page++) {
      $releases = Invoke-Retrying { Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases?per_page=100&page=$page" -Headers @{ "User-Agent" = "${cli}-install" } }
      $tag = ($releases | Where-Object { -not $_.draft -and $_.tag_name -match $tagPattern } | Select-Object -First 1).tag_name
      if (-not $releases) { break }
    }
  }
  if (-not $tag) { Fail "could not find a $channel release; set ${env}VERSION" }
  $version = $tag.Substring(1)
}
if ($version -match '-preview\\.') {
  Write-Warning "${cli} $version is a preview build. Preview builds are cut by maintainers from unreleased branches to exercise the release pipeline. They can be broken, receive no fixes, and are never offered as updates. Set ${env}CHANNEL=stable (the default) for a supported build."
  if ($channel -ne "preview" -and -not $env:${env}VERSION) {
    Fail "refusing a preview build that was not explicitly requested"
  }
}

$stem = "${cli}-$version-win32-$arch"
$archive = "$stem.zip"
$versionsDir = Join-Path $appHome "runtime\\versions"
$targetDir = Join-Path $versionsDir $version
$marker = Join-Path $targetDir ".install-complete"

if ((Test-Path $marker) -and ((Get-Content $marker -Raw).Trim() -eq $version)) {
  Step "Version $version is already downloaded."
} else {
  New-Item -ItemType Directory -Force -Path $versionsDir | Out-Null
  $staging = Join-Path $versionsDir (".staging-" + [System.IO.Path]::GetRandomFileName())
  New-Item -ItemType Directory -Path $staging | Out-Null
  try {
    if ($interactive) { [Console]::Error.Write("\`r$esc[2K") }
    [Console]::Error.WriteLine("  \${muted}Installing$reset ${name} $bold$version$reset\`n")
    Step "Downloading..."
    try {
      Fetch "$baseUrl/v$version/SHA256SUMS" (Join-Path $staging "SHA256SUMS")
    } catch {
      $status = $_.Exception.Response.StatusCode.value__
      if ($status -eq 404) {
        Fail "${missingArchive404Message}"
      }
      throw
    }
    Fetch "$baseUrl/v$version/$archive" (Join-Path $staging $archive) -progress

    Step "Verifying the download..."

    $expected = (Get-Content (Join-Path $staging "SHA256SUMS") | Where-Object { $_ -match "\\s\\*?$([regex]::Escape($archive))$" } | Select-Object -First 1)
    if (-not $expected) { Fail "$archive is not listed in SHA256SUMS" }
    $expected = ($expected -split "\\s+")[0].ToLowerInvariant()
    $actual = (Get-FileHash -Algorithm SHA256 (Join-Path $staging $archive)).Hash.ToLowerInvariant()
    if ($actual -ne $expected) { Fail "checksum mismatch for $archive" }

    Step "Extracting ${name}..."
    # The archive module reads the global preference, not the caller's local scope.
    $savedProgress = $global:ProgressPreference
    try {
      $global:ProgressPreference = "SilentlyContinue"
      Expand-Archive -Path (Join-Path $staging $archive) -DestinationPath $staging -Force
    } finally { $global:ProgressPreference = $savedProgress }
    Get-ChildItem (Join-Path $staging $stem) | Move-Item -Destination $staging
    Remove-Item (Join-Path $staging $stem), (Join-Path $staging $archive), (Join-Path $staging "SHA256SUMS") -Recurse -Force

    & (Join-Path $staging "${cli}.exe") --version | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "the downloaded executable does not run" }
    Set-Content -Path (Join-Path $staging ".install-complete") -Value $version -NoNewline

    if (Test-Path $targetDir) { Remove-Item $targetDir -Recurse -Force }
    Move-Item $staging $targetDir
  } catch {
    if (Test-Path $staging) { Remove-Item $staging -Recurse -Force }
    throw
  }
}

Step "Setting up the ${cli} command..."
New-Item -ItemType Directory -Force -Path $binDir | Out-Null
$shim = Join-Path $binDir "${cli}.cmd"
# Replace only a shim that runs a version in this home; never the desktop app's or another ${cli}.
if (Test-Path -LiteralPath $shim) {
  $existingTarget = ""
  # The shim is UTF-8 without a BOM; Windows PowerShell 5.1 reads files as ANSI by default.
  # Only a shim exactly as written here counts; a user's wrapper that also runs ${cli}.exe does not.
  $existing = [System.IO.File]::ReadAllText($shim, [System.Text.Encoding]::UTF8)
  if ($existing -match '^@echo off\\r?\\n"([^"]+)" %\\*\\s*$') { $existingTarget = $Matches[1] }
  # Full paths, so a target like versions\\..\\other cannot pass as ours.
  $ownedPrefix = [System.IO.Path]::GetFullPath($versionsDir).TrimEnd('\\', '/') + [System.IO.Path]::DirectorySeparatorChar
  if ($existingTarget) { $existingTarget = [System.IO.Path]::GetFullPath($existingTarget) }
  # Exactly <version>\\${cli}.exe, never another program inside a version.
  $owned = $existingTarget.StartsWith($ownedPrefix, [System.StringComparison]::OrdinalIgnoreCase) -and
    ($existingTarget.Substring($ownedPrefix.Length) -match '^[^\\\\/]+\\\\${cliExeRegex}$')
  if (-not $owned) {
    Fail "another ${cli} is already at $shim. Remove it and run this again, or run $(Join-Path $targetDir '${cli}.exe') directly."
  }
}
# UTF-8 without a BOM: cmd.exe reads the shim as-is, and ASCII would corrupt
# non-ASCII characters in the user's home path.
[System.IO.File]::WriteAllText($shim, "@echo off\`r\`n\`"$(Join-Path $targetDir '${cli}.exe')\`" %*", (New-Object System.Text.UTF8Encoding $false))
# Pruning keeps what this shim points at; a background service cannot see $binDir otherwise.
$launchers = Join-Path $appHome "runtime\\launchers"
$shimPath = (Resolve-Path -LiteralPath $shim).Path
if (-not ((Test-Path $launchers) -and ((Get-Content $launchers) -contains $shimPath))) {
  [System.IO.File]::AppendAllText($launchers, "$shimPath\`r\`n", (New-Object System.Text.UTF8Encoding $false))
}
if ($interactive) { [Console]::Error.Write("\`r$esc[2K") }
[Console]::Error.WriteLine("  \${green}Installed ${name} $version$reset\`n")
if ($binDir.Contains(";")) {
  # PATH would split the folder at the \`;\`, so name the command in full instead.
  Write-Host "  Run \${bold}& '$($shim.Replace("'", "''"))'$reset to get started.\`n"
} else {
  # Either side may end in a separator. Trim only here: a drive root keeps its \`\\\` for Join-Path.
  $added = ($env:PATH -split ";" | ForEach-Object { $_.TrimEnd('\\', '/') }) -notcontains $binDir.TrimEnd('\\', '/')
  # \`irm | iex\` runs in the user's own session, so ${cli} works in this window right away.
  # Last, so it never shadows another ${cli}.
  if ($added) { $env:Path = "$env:Path;$binDir" }
  # A ${cli} earlier on PATH runs instead, so name this one in full.
  $first = Get-Command ${cli} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($first -and [System.IO.Path]::GetFullPath($first.Source) -ne [System.IO.Path]::GetFullPath($shimPath)) {
    Write-Host "  Another ${cli} at $($first.Source) runs first, so run \${bold}& '$($shim.Replace("'", "''"))'$reset to use this one.\`n"
  } elseif ($added) {
    Write-Host "  Run \${bold}${cli}$reset to get started. For new windows, add $binDir to your PATH.\`n"
  } else {
    Write-Host "  Run \${bold}${cli}$reset to use ${name} here, or \${bold}${cli} up$reset to use it from your other devices.\`n"
  }
}
`;
}

export interface GenerateInstallScriptsResult {
  readonly drifted: ReadonlyArray<string>;
}

export function generateInstallScripts(options: {
  readonly repoRoot: string;
  readonly check: boolean;
  readonly branding?: AppBranding;
}): GenerateInstallScriptsResult {
  const branding = options.branding ?? PAPILOT_BRANDING;
  const targets: ReadonlyArray<{
    readonly relPath: string;
    readonly content: string;
    readonly mode?: number;
  }> = [
    { relPath: "scripts/install.sh", content: renderInstallSh(branding), mode: 0o755 },
    { relPath: "scripts/install.ps1", content: renderInstallPs1(branding) },
  ];

  const drifted: string[] = [];
  for (const target of targets) {
    const absPath = NodePath.join(options.repoRoot, target.relPath);
    const current = NodeFS.existsSync(absPath) ? NodeFS.readFileSync(absPath, "utf8") : null;
    if (current !== target.content) {
      drifted.push(target.relPath);
      if (!options.check) {
        NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
        NodeFS.writeFileSync(absPath, target.content, "utf8");
        if (target.mode !== undefined) {
          NodeFS.chmodSync(absPath, target.mode);
        }
      }
    }
  }
  return { drifted };
}

function main(): void {
  const check = process.argv.includes("--check");
  const repoRoot = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "..",
    "..",
  );
  const result = generateInstallScripts({ repoRoot, check });

  if (check) {
    if (result.drifted.length > 0) {
      console.error(
        `generate-install-scripts --check failed: ${result.drifted.join(", ")} out of date. Run \`node papilot/scripts/generate-install-scripts.ts\`.`,
      );
      process.exit(1);
    }
    console.log("generate-install-scripts --check: OK.");
    return;
  }

  console.log(
    result.drifted.length === 0
      ? "generate-install-scripts: up to date."
      : `generate-install-scripts: updated ${result.drifted.join(", ")}.`,
  );
}

const isMain =
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url));

if (isMain) {
  main();
}
