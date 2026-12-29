#!/bin/sh
# Outil des plugins SpotiRust : créer, compiler, installer et recharger à chaud.
set -eu

ROOT=$(cd "$(dirname "$0")" && pwd)
SDK="$ROOT/sdk"
TARGET=wasm32-unknown-unknown

case "$(uname -s)" in
  Darwin) DATA="$HOME/Library/Application Support/SpotiRust" ;;
  MINGW*|MSYS*|CYGWIN*) DATA="$APPDATA/SpotiRust" ;;
  *) DATA="$HOME/.config/SpotiRust" ;;
esac
INSTALLED="$DATA/plugins"

say() { printf '\033[1m%s\033[0m %s\n' "$1" "$2"; }
fail() { printf '\033[31merreur\033[0m %s\n' "$1" >&2; exit 1; }

usage() {
  cat <<TEXT
Usage : plugin.sh <commande> [options]

  new <id> [--ui] [--sans-effet] [--pc | --mobile]
                                   Crée un plugin dans ./<id> (effet Rust, + script si --ui)
                                   Compatible PC et mobile, sauf --pc ou --mobile (un seul des deux)
  build [dossier]                  Compile et installe le plugin (défaut : dossier courant)
  watch [dossier]                  Recompile et réinstalle à chaque modification
  install [dossier]                Installe sans compiler (plugin d'interface seul)
  list                             Plugins installés
  remove <id>                      Désinstalle un plugin
  where                            Dossier des plugins de SpotiRust
TEXT
}

json_field() {
  python3 -c 'import json,sys; v=json.load(open(sys.argv[1])).get(sys.argv[2]); print(v if isinstance(v,str) else "")' "$1" "$2"
}

check_id() {
  printf '%s' "$1" | grep -Eq '^[a-z0-9_-]{1,48}$' || fail "identifiant « $1 » refusé : minuscules, chiffres, - et _ seulement"
}

cmd_new() {
  [ $# -ge 1 ] || fail "donne un identifiant : plugin.sh new mon-effet"
  id=$1; shift
  check_id "$id"
  ui=0; effect=1; platforms=""
  for option in "$@"; do
    case $option in
      --ui) ui=1 ;;
      --sans-effet) effect=0; ui=1 ;;
      --pc) [ -z "$platforms" ] || fail "choisis --pc ou --mobile ; sans option, le plugin vise les deux"; platforms='"desktop"' ;;
      --mobile) [ -z "$platforms" ] || fail "choisis --pc ou --mobile ; sans option, le plugin vise les deux"; platforms='"mobile"' ;;
      *) fail "option inconnue : $option" ;;
    esac
  done
  # Dans un terminal et sans option, la question est posée ; un script garde « les deux ».
  if [ -z "$platforms" ] && [ -t 0 ]; then
    printf 'Où marche ce plugin ? [1] PC et mobile (défaut)  [2] PC seulement  [3] mobile seulement : '
    read -r answer || answer=""
    case $answer in
      ""|1) ;;
      2) platforms='"desktop"' ;;
      3) platforms='"mobile"' ;;
      *) fail "réponds 1, 2 ou 3" ;;
    esac
  fi
  platforms=${platforms:-'"desktop", "mobile"'}
  [ ! -e "$id" ] || fail "le dossier $id existe déjà"
  mkdir -p "$id"
  name=$(printf '%s' "$id" | tr '_-' '  ' | awk '{ $1 = toupper(substr($1,1,1)) substr($1,2); print }')
  fields="\"effect\": \"effect.wasm\""
  [ $effect = 1 ] || fields=""
  if [ $effect = 1 ]; then
    mkdir -p "$id/src"
    sed -e "s|__ID__|$id|" -e "s|__SDK__|$SDK|" "$ROOT/modele/Cargo.toml" > "$id/Cargo.toml"
    cp "$ROOT/modele/src/lib.rs" "$id/src/lib.rs"
    printf 'target/\n' > "$id/.gitignore"
  fi
  if [ $ui = 1 ]; then
    sed "s|__NAME__|$name|" "$ROOT/modele/plugin.js" > "$id/plugin.js"
    [ -z "$fields" ] && fields="\"script\": \"plugin.js\"" || fields="$fields,
  \"script\": \"plugin.js\""
  fi
  cat > "$id/plugin.json" <<JSON
{
  "id": "$id",
  "name": "$name",
  "version": "0.1.0",
  "author": "",
  "description": "",
  "platforms": [$platforms],
  $fields
}
JSON
  say "créé" "$id/"
  printf '  cd %s && "%s" watch\n' "$id" "$ROOT/plugin.sh"
}

# Compile l'effet si le plugin a un Cargo.toml, puis copie ce que l'app doit servir.
build() {
  dir=$(cd "${1:-.}" && pwd)
  [ -f "$dir/plugin.json" ] || fail "pas de plugin.json dans $dir"
  id=$(json_field "$dir/plugin.json" id)
  check_id "$id"
  effect=$(json_field "$dir/plugin.json" effect)
  staged=$(mktemp -d)
  if [ -n "$effect" ]; then
    [ -f "$dir/Cargo.toml" ] || fail "plugin.json annonce un effet mais il n'y a pas de Cargo.toml"
    rustup target list --installed 2>/dev/null | grep -q "^$TARGET$" || rustup target add "$TARGET"
    crate=$(cd "$dir" && cargo metadata --format-version 1 --no-deps | python3 -c 'import json,os,sys; m=json.load(sys.stdin); d=os.getcwd(); p=[p for p in m["packages"] if os.path.dirname(p["manifest_path"])==d][0]; print(p["name"]); print(m["target_directory"])')
    package=$(printf '%s\n' "$crate" | sed -n 1p)
    target_dir=$(printf '%s\n' "$crate" | sed -n 2p)
    (cd "$dir" && cargo build --quiet --release --target "$TARGET" -p "$package") || { rm -rf "$staged"; return 1; }
    cp "$target_dir/$TARGET/release/$(printf '%s' "$package" | tr '-' '_').wasm" "$staged/$effect"
  fi
  install_files "$dir" "$id" "$staged"
}

install_files() {
  dir=$1; id=$2; staged=$3
  (cd "$dir" && find . -path ./target -prune -o -path ./src -prune -o -type f \( -name '*.json' -o -name '*.js' -o -name '*.mjs' -o -name '*.css' -o -name '*.svg' -o -name '*.png' -o -name '*.jpg' -o -name '*.webp' -o -name '*.woff2' \) -print) | while read -r file; do
    case $file in ./Cargo.lock) continue ;; esac
    mkdir -p "$staged/$(dirname "$file")"
    cp "$dir/$file" "$staged/$file"
  done
  mkdir -p "$INSTALLED"
  rm -rf "$INSTALLED/$id.new"
  mv "$staged" "$INSTALLED/$id.new"
  rm -rf "$INSTALLED/$id"
  mv "$INSTALLED/$id.new" "$INSTALLED/$id"
  say "installé" "$id → $INSTALLED/$id"
}

fingerprint() {
  (cd "$1" && find . -path ./target -prune -o -type f -print | sort | xargs stat -f '%m %N' 2>/dev/null || find . -path ./target -prune -o -type f -printf '%T@ %p\n' | sort) | cksum
}

cmd_watch() {
  dir=${1:-.}
  last=""
  say "surveillance" "$(cd "$dir" && pwd) (Ctrl-C pour arrêter)"
  while :; do
    now=$(fingerprint "$dir")
    if [ "$now" != "$last" ]; then
      last=$now
      build "$dir" || printf '\033[33men attente\033[0m corrige l’erreur, la compilation repartira toute seule\n'
    fi
    sleep 1
  done
}

case ${1:-} in
  new) shift; cmd_new "$@" ;;
  build) shift; build "${1:-.}" ;;
  watch) shift; cmd_watch "${1:-.}" ;;
  install)
    shift
    dir=$(cd "${1:-.}" && pwd)
    id=$(json_field "$dir/plugin.json" id)
    check_id "$id"
    install_files "$dir" "$id" "$(mktemp -d)"
    ;;
  list) ls -1 "$INSTALLED" 2>/dev/null || true ;;
  remove) shift; [ $# = 1 ] || fail "donne l'identifiant"; check_id "$1"; rm -rf "${INSTALLED:?}/$1"; say "retiré" "$1" ;;
  where) printf '%s\n' "$INSTALLED" ;;
  *) usage ;;
esac
