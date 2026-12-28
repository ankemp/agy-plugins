#!/usr/bin/env bash
set -euo pipefail

DEFAULT_MARKETPLACE_URL="https://raw.githubusercontent.com/ankemp/agy-plugins/main/marketplace.json"
DEFAULT_REPO_SLUG="ankemp/agy-plugins"
DEFAULT_INSTALLER_URL="https://ankemp.github.io/agy-plugins/install.sh"
MIN_NODE_MAJOR=22
MIN_NODE_MINOR=20

MARKETPLACE_URL="${AGY_MARKETPLACE_URL:-$DEFAULT_MARKETPLACE_URL}"
REPO_SLUG="${AGY_PLUGINS_REPO:-$DEFAULT_REPO_SLUG}"
AGY_BIN="${AGY_BIN:-agy}"
ALLOW_INSECURE_HTTP="${AGY_ALLOW_INSECURE_HTTP:-0}"

OPT_ALL=0
OPT_LIST=0
OPT_DRY_RUN=0
OPT_VERIFY_ATTESTATION=0
REQUESTED_PLUGINS=()

usage() {
  cat <<EOF
Install local Google Antigravity plugins from ${REPO_SLUG}.

Usage:
  curl -fsSL ${DEFAULT_INSTALLER_URL} | bash
  curl -fsSL ${DEFAULT_INSTALLER_URL} | bash -s -- [options] [plugin...]

Options:
  -a, --all                   Install all plugins in the catalog without prompting
  -l, --list                  List available plugins and installed status
  -n, --dry-run               Print planned actions without downloading or installing
      --verify-attestation    Verify GitHub build attestation with gh before installing
      --marketplace-url URL   Override catalog URL (default: AGY_MARKETPLACE_URL)
      --plugin NAME           Plugin name to install (repeatable)
  -h, --help                  Show this help text

Environment:
  AGY_MARKETPLACE_URL         Override marketplace.json URL
  AGY_PLUGINS_REPO            Override GitHub repo slug for attestation checks
  AGY_BIN                     Override agy CLI executable name or path
EOF
}

die() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    -a|--all)
      OPT_ALL=1
      shift
      ;;
    -l|--list)
      OPT_LIST=1
      shift
      ;;
    -n|--dry-run)
      OPT_DRY_RUN=1
      shift
      ;;
    --verify-attestation)
      OPT_VERIFY_ATTESTATION=1
      shift
      ;;
    --marketplace-url)
      [ "$#" -ge 2 ] || die "Missing value for --marketplace-url"
      MARKETPLACE_URL="$2"
      shift 2
      ;;
    --marketplace-url=*)
      MARKETPLACE_URL="${1#*=}"
      [ -n "$MARKETPLACE_URL" ] || die "Missing value for --marketplace-url"
      shift
      ;;
    --plugin)
      [ "$#" -ge 2 ] || die "Missing value for --plugin"
      REQUESTED_PLUGINS[${#REQUESTED_PLUGINS[@]}]="$2"
      shift 2
      ;;
    --plugin=*)
      plugin_val="${1#*=}"
      [ -n "$plugin_val" ] || die "Missing value for --plugin"
      REQUESTED_PLUGINS[${#REQUESTED_PLUGINS[@]}]="$plugin_val"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while [ "$#" -gt 0 ]; do
        REQUESTED_PLUGINS[${#REQUESTED_PLUGINS[@]}]="$1"
        shift
      done
      ;;
    -*)
      die "Unknown option: $1 (run with --help for usage)"
      ;;
    *)
      REQUESTED_PLUGINS[${#REQUESTED_PLUGINS[@]}]="$1"
      shift
      ;;
  esac
done

validate_url() {
  local url="$1"
  local label="$2"
  case "$url" in
    https://*)
      return 0
      ;;
    http://*)
      if [ "$ALLOW_INSECURE_HTTP" = "1" ]; then
        return 0
      fi
      die "${label} must use https:// (got: ${url})"
      ;;
    *)
      die "${label} must use https:// (got: ${url})"
      ;;
  esac
}

require_cmd() {
  local cmd="$1"
  local hint="$2"
  if ! command -v "$cmd" >/dev/null 2>&1; then
    die "Required command not found: ${cmd}. ${hint}"
  fi
}

check_node_version() {
  require_cmd "node" "Install Node.js >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0."
  local check_output
  if ! check_output="$(node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
const reqMaj = Number(process.argv[1]);
const reqMin = Number(process.argv[2]);
if (!Number.isFinite(maj) || !Number.isFinite(min) || maj < reqMaj || (maj === reqMaj && min < reqMin)) {
  console.error(process.versions.node);
  process.exit(1);
}
console.log(process.versions.node);
' "$MIN_NODE_MAJOR" "$MIN_NODE_MINOR" 2>&1)"; then
    die "Node.js >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}.0 is required (found v${check_output})."
  fi
}

compute_sha256() {
  local file_path="$1"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$file_path" | awk '{print tolower($1)}'
  elif command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$file_path" | awk '{print tolower($1)}'
  else
    node -e '
const fs = require("node:fs");
const crypto = require("node:crypto");
const hash = crypto.createHash("sha256");
hash.update(fs.readFileSync(process.argv[1]));
console.log(hash.digest("hex"));
' "$file_path"
  fi
}

has_array_item() {
  local needle="$1"
  shift
  local item
  for item in "$@"; do
    if [ "$item" = "$needle" ]; then
      return 0
    fi
  done
  return 1
}

validate_url "$MARKETPLACE_URL" "Marketplace URL"
require_cmd "curl" "Install curl and retry."
check_node_version

if [ "$OPT_LIST" -eq 0 ] && [ "$OPT_DRY_RUN" -eq 0 ]; then
  require_cmd "unzip" "Install unzip and retry."
fi

if [ "$OPT_LIST" -eq 0 ]; then
  require_cmd "$AGY_BIN" "Install the Antigravity CLI (agy) and ensure it is on PATH."
fi

if [ "$OPT_VERIFY_ATTESTATION" -eq 1 ] && [ "$OPT_DRY_RUN" -eq 0 ] && [ "$OPT_LIST" -eq 0 ]; then
  require_cmd "gh" "Install the GitHub CLI (gh) or omit --verify-attestation."
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR:-}"' EXIT

CATALOG_JSON="$TMP_DIR/marketplace.json"
CATALOG_TSV="$TMP_DIR/catalog.tsv"
INSTALLED_JSON="$TMP_DIR/installed.json"
INSTALLED_TSV="$TMP_DIR/installed.tsv"

printf 'Fetching catalog from %s...\n' "$MARKETPLACE_URL"
curl -fsSL -o "$CATALOG_JSON" "$MARKETPLACE_URL"

if command -v "$AGY_BIN" >/dev/null 2>&1; then
  if ! "$AGY_BIN" plugin list --json >"$INSTALLED_JSON" 2>/dev/null; then
    printf '[]\n' >"$INSTALLED_JSON"
  fi
else
  printf '[]\n' >"$INSTALLED_JSON"
fi

node -e '
const fs = require("node:fs");
const path = require("node:path");
const catalogPath = process.argv[1];
const allowInsecure = process.argv[2] === "1";

const raw = fs.readFileSync(catalogPath, "utf8");
const data = JSON.parse(raw);
if (!data || !Array.isArray(data.plugins) || data.plugins.length === 0) {
  throw new Error("marketplace.json must define a non-empty plugins array.");
}

const nameRe = /^[a-z0-9-]+$/;
const shaRe = /^[a-f0-9]{64}$/i;
const cleanText = (v) => String(v ?? "").replace(/[\t\r\n]+/g, " ").trim();

const lines = [];
for (let i = 0; i < data.plugins.length; i += 1) {
  const entry = data.plugins[i];
  const name = typeof entry?.name === "string" ? entry.name.trim() : "";
  if (!nameRe.test(name)) {
    throw new Error(`Invalid plugin name at index ${i}: "${name}"`);
  }
  const version = typeof entry?.version === "string" ? entry.version.trim() : "";
  if (!version) {
    throw new Error(`Missing version for plugin "${name}"`);
  }
  const url = typeof entry?.source?.url === "string" ? entry.source.url.trim() : "";
  const urlOk = url.startsWith("https://") || (allowInsecure && url.startsWith("http://"));
  if (!urlOk) {
    throw new Error(`Plugin "${name}" source.url must start with https:// (got "${url}")`);
  }
  const parsed = new URL(url);
  const archive = path.posix.basename(parsed.pathname);
  if (!archive.endsWith(".zip")) {
    throw new Error(`Plugin "${name}" source.url archive must end with .zip (got "${archive}")`);
  }
  const sha = typeof entry?.source?.sha256 === "string" ? entry.source.sha256.trim().toLowerCase() : "";
  if (!shaRe.test(sha)) {
    throw new Error(`Plugin "${name}" source.sha256 must be 64 hex characters`);
  }
  const desc = cleanText(entry?.description);
  lines.push([name, version, url, sha, archive, desc].join("\t"));
}
process.stdout.write(lines.join("\n") + "\n");
' "$CATALOG_JSON" "$ALLOW_INSECURE_HTTP" >"$CATALOG_TSV"

node -e '
const fs = require("node:fs");
try {
  const parsed = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!Array.isArray(parsed)) {
    process.exit(0);
  }
  const lines = [];
  for (const item of parsed) {
    if (item && typeof item.name === "string" && item.name.trim()) {
      const ver = typeof item.version === "string" ? item.version.trim() : "";
      lines.push([item.name.trim(), ver].join("\t"));
    }
  }
  if (lines.length > 0) {
    process.stdout.write(lines.join("\n") + "\n");
  }
} catch {
  // Ignore invalid output from agy plugin list --json.
}
' "$INSTALLED_JSON" >"$INSTALLED_TSV"

PLUGIN_NAMES=()
PLUGIN_VERSIONS=()
PLUGIN_URLS=()
PLUGIN_SHAS=()
PLUGIN_ARCHIVES=()
PLUGIN_DESCS=()

while IFS=$'\t' read -r p_name p_ver p_url p_sha p_archive p_desc; do
  [ -n "$p_name" ] || continue
  idx="${#PLUGIN_NAMES[@]}"
  PLUGIN_NAMES[$idx]="$p_name"
  PLUGIN_VERSIONS[$idx]="$p_ver"
  PLUGIN_URLS[$idx]="$p_url"
  PLUGIN_SHAS[$idx]="$p_sha"
  PLUGIN_ARCHIVES[$idx]="$p_archive"
  PLUGIN_DESCS[$idx]="$p_desc"
done <"$CATALOG_TSV"

[ "${#PLUGIN_NAMES[@]}" -gt 0 ] || die "No plugins found in marketplace.json."

find_plugin_index() {
  local target="$1"
  local i=0
  while [ "$i" -lt "${#PLUGIN_NAMES[@]}" ]; do
    if [ "${PLUGIN_NAMES[$i]}" = "$target" ]; then
      printf '%s' "$i"
      return 0
    fi
    i=$((i + 1))
  done
  return 1
}

get_installed_version() {
  local target="$1"
  local i_name=""
  local i_ver=""
  while IFS=$'\t' read -r i_name i_ver; do
    if [ "$i_name" = "$target" ]; then
      printf '%s' "$i_ver"
      return 0
    fi
  done <"$INSTALLED_TSV"
  return 1
}

format_status() {
  local name="$1"
  local latest="$2"
  local current=""
  if current="$(get_installed_version "$name")"; then
    if [ -n "$current" ] && [ "$current" != "$latest" ]; then
      printf ' [installed v%s -> update v%s]' "$current" "$latest"
    elif [ -n "$current" ]; then
      printf ' [installed v%s]' "$current"
    else
      printf ' [installed]'
    fi
  fi
}

print_catalog() {
  local numbered="$1"
  local i=0
  local status=""
  while [ "$i" -lt "${#PLUGIN_NAMES[@]}" ]; do
    status="$(format_status "${PLUGIN_NAMES[$i]}" "${PLUGIN_VERSIONS[$i]}")"
    if [ "$numbered" -eq 1 ]; then
      printf '  %d) %s (v%s)%s\n' "$((i + 1))" "${PLUGIN_NAMES[$i]}" "${PLUGIN_VERSIONS[$i]}" "$status"
      if [ -n "${PLUGIN_DESCS[$i]}" ]; then
        printf '     %s\n' "${PLUGIN_DESCS[$i]}"
      fi
    else
      printf '%s  v%s%s\n' "${PLUGIN_NAMES[$i]}" "${PLUGIN_VERSIONS[$i]}" "$status"
      if [ -n "${PLUGIN_DESCS[$i]}" ]; then
        printf '  %s\n' "${PLUGIN_DESCS[$i]}"
      fi
    fi
    i=$((i + 1))
  done
}

if [ "$OPT_LIST" -eq 1 ]; then
  print_catalog 0
  exit 0
fi

SELECTED_INDICES=()

if [ "$OPT_ALL" -eq 1 ]; then
  i=0
  while [ "$i" -lt "${#PLUGIN_NAMES[@]}" ]; do
    SELECTED_INDICES[${#SELECTED_INDICES[@]}]="$i"
    i=$((i + 1))
  done
elif [ "${#REQUESTED_PLUGINS[@]}" -gt 0 ]; then
  for req_raw in "${REQUESTED_PLUGINS[@]}"; do
    req_split="$(printf '%s' "$req_raw" | tr ',' ' ')"
    for req in $req_split; do
      [ -n "$req" ] || continue
      if idx="$(find_plugin_index "$req")"; then
        if [ "${#SELECTED_INDICES[@]}" -eq 0 ] || ! has_array_item "$idx" "${SELECTED_INDICES[@]}"; then
          SELECTED_INDICES[${#SELECTED_INDICES[@]}]="$idx"
        fi
      else
        valid_list="${PLUGIN_NAMES[*]}"
        die "Unknown plugin: ${req}. Available plugins: ${valid_list}"
      fi
    done
  done
else
  input_fd=""
  if [ -r /dev/tty ] && { exec 3</dev/tty; } 2>/dev/null; then
    input_fd="3"
  elif [ -t 0 ]; then
    input_fd="0"
  else
    die "No interactive terminal detected. Pass plugin names (e.g. ... | bash -s -- agy-todo) or --all."
  fi

  printf '\nAvailable Antigravity plugins:\n'
  print_catalog 1
  printf '\n'

  while true; do
    printf 'Select plugins (numbers like "1 2", "all", or "q" to quit) [all]: '
    if ! IFS= read -r -u "$input_fd" selection; then
      printf '\n'
      die "No selection received. Aborting."
    fi
    selection="$(printf '%s' "$selection" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    lower_sel="$(printf '%s' "$selection" | tr '[:upper:]' '[:lower:]')"

    if [ -z "$lower_sel" ] || [ "$lower_sel" = "a" ] || [ "$lower_sel" = "all" ]; then
      i=0
      while [ "$i" -lt "${#PLUGIN_NAMES[@]}" ]; do
        SELECTED_INDICES[${#SELECTED_INDICES[@]}]="$i"
        i=$((i + 1))
      done
      break
    fi

    if [ "$lower_sel" = "q" ] || [ "$lower_sel" = "quit" ]; then
      printf 'Canceled. No plugins were installed.\n'
      if [ "$input_fd" = "3" ]; then
        exec 3<&-
      fi
      exit 0
    fi

    normalized="$(printf '%s' "$selection" | tr ',' ' ')"
    invalid=0
    SELECTED_INDICES=()
    for token in $normalized; do
      case "$token" in
        *[!0-9]*|"")
          invalid=1
          break
          ;;
      esac
      if [ "$token" -lt 1 ] || [ "$token" -gt "${#PLUGIN_NAMES[@]}" ]; then
        invalid=1
        break
      fi
      idx=$((token - 1))
      if [ "${#SELECTED_INDICES[@]}" -eq 0 ] || ! has_array_item "$idx" "${SELECTED_INDICES[@]}"; then
        SELECTED_INDICES[${#SELECTED_INDICES[@]}]="$idx"
      fi
    done

    if [ "$invalid" -eq 0 ] && [ "${#SELECTED_INDICES[@]}" -gt 0 ]; then
      break
    fi
    printf 'Invalid selection "%s". Enter numbers from 1 to %d, "all", or "q".\n' "$selection" "${#PLUGIN_NAMES[@]}"
  done

  if [ "$input_fd" = "3" ]; then
    exec 3<&-
  fi
fi

[ "${#SELECTED_INDICES[@]}" -gt 0 ] || die "No plugins selected."

INSTALLED_SUMMARY=()
mkdir -p "$TMP_DIR/unpacked"

for idx in "${SELECTED_INDICES[@]}"; do
  name="${PLUGIN_NAMES[$idx]}"
  version="${PLUGIN_VERSIONS[$idx]}"
  zip_url="${PLUGIN_URLS[$idx]}"
  expected_sha="${PLUGIN_SHAS[$idx]}"
  archive_name="${PLUGIN_ARCHIVES[$idx]}"

  if [ "$OPT_DRY_RUN" -eq 1 ]; then
    printf '[dry-run] Would download %s (v%s) from %s\n' "$name" "$version" "$zip_url"
    printf '[dry-run] Would verify SHA-256 %s\n' "$expected_sha"
    if [ "$OPT_VERIFY_ATTESTATION" -eq 1 ]; then
      printf '[dry-run] Would verify attestation via gh for %s\n' "$REPO_SLUG"
    fi
    printf '[dry-run] Would extract and run: %s plugin install <tmp>/unpacked/%s\n' "$AGY_BIN" "$name"
    INSTALLED_SUMMARY[${#INSTALLED_SUMMARY[@]}]="${name} v${version}"
    continue
  fi

  zip_path="$TMP_DIR/$archive_name"
  extract_dir="$TMP_DIR/unpacked/$name"

  printf '\nInstalling %s v%s...\n' "$name" "$version"
  printf '  Downloading %s\n' "$archive_name"
  curl -fsSL -o "$zip_path" "$zip_url"

  actual_sha="$(compute_sha256 "$zip_path")"
  if [ "$actual_sha" != "$expected_sha" ]; then
    die "SHA-256 mismatch for ${archive_name}: expected ${expected_sha}, got ${actual_sha}"
  fi
  printf '  Verified SHA-256 checksum\n'

  if [ "$OPT_VERIFY_ATTESTATION" -eq 1 ]; then
    printf '  Verifying build attestation...\n'
    gh attestation verify "$zip_path" --repo "$REPO_SLUG"
  fi

  rm -rf "$extract_dir"
  mkdir -p "$extract_dir"
  unzip -q "$zip_path" -d "$extract_dir"

  if [ ! -f "$extract_dir/plugin.json" ]; then
    die "Extracted archive for ${name} is missing plugin.json at archive root."
  fi

  printf '  Running %s plugin install...\n' "$AGY_BIN"
  "$AGY_BIN" plugin install "$extract_dir"
  INSTALLED_SUMMARY[${#INSTALLED_SUMMARY[@]}]="${name} v${version}"
done

printf '\nDone:\n'
for item in "${INSTALLED_SUMMARY[@]}"; do
  printf '  - %s\n' "$item"
done
