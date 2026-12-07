#!/bin/sh
# Install the dt skills for a harness that is not Claude Code (Claude Code installs the plugin).
#
#   sh install.sh [--harness agents|opencode]
#
#   agents    (default) skills into ~/.agents/skills, which Codex, OpenCode and other Agent Skills
#             harnesses read. No subagents are installed: the skills fall back to a general agent.
#   opencode  skills into ~/.config/opencode/skills and the planner, implementer and reviewer as
#             OpenCode subagents into ~/.config/opencode/agents.
#
# The toolkit is copied to $DT_HOME (default ${XDG_DATA_HOME:-~/.local/share}/dt) with every
# ${CLAUDE_PLUGIN_ROOT} replaced by that path. Skills and agents are named dt-<name> (Claude Code's
# dt:<name>), since these harnesses share one flat namespace. Re-running replaces what an earlier run
# installed; it refuses to touch a dt-* entry or a $DT_HOME it did not create.
set -eu

harness=agents
while [ $# -gt 0 ]; do
    case $1 in
    --harness)
        [ $# -ge 2 ] || { echo "install: --harness needs a value" >&2; exit 2; }
        harness=$2
        shift 2
        ;;
    -h | --help)
        sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
        exit 0
        ;;
    *)
        echo "install: unknown argument '$1' (usage: install.sh [--harness agents|opencode])" >&2
        exit 2
        ;;
    esac
done

case $harness in
agents)
    skills_dir=$HOME/.agents/skills
    agents_dir=
    ;;
opencode)
    skills_dir=${XDG_CONFIG_HOME:-$HOME/.config}/opencode/skills
    agents_dir=${XDG_CONFIG_HOME:-$HOME/.config}/opencode/agents
    ;;
*)
    echo "install: unknown harness '$harness' (agents or opencode)" >&2
    exit 2
    ;;
esac

src=$(cd "$(dirname "$0")" && pwd)
home=${DT_HOME:-${XDG_DATA_HOME:-$HOME/.local/share}/dt}
marker=.dt-installed
[ -f "$src/skills/fix/SKILL.md" ] || { echo "install: $src is not the dt plugin" >&2; exit 1; }
case $home in
/*) ;;
*) echo "install: DT_HOME must be an absolute path, got '$home'" >&2; exit 2 ;;
esac

# Ours: absent, or carries the marker an earlier run left.
owned() { [ ! -e "$1" ] || [ -f "$1/$marker" ] || [ -f "$1.$marker" ]; }
owned "$home" || { echo "install: $home exists and was not made by install.sh" >&2; exit 1; }
for skill in "$src"/skills/*/; do
    target=$skills_dir/dt-$(basename "$skill")
    owned "$target" || { echo "install: $target exists and was not made by install.sh" >&2; exit 1; }
done
if [ -n "$agents_dir" ]; then
    for agent in "$src"/agents/*.md; do
        target=$agents_dir/dt-$(basename "$agent")
        owned "$target" || { echo "install: $target exists and was not made by install.sh" >&2; exit 1; }
    done
fi

# sed replacement text: escape the delimiter, & and backslash in the path.
esc=$(printf '%s' "$home" | sed 's/[|&\\]/\\&/g')
rewrite() {
    # shellcheck disable=SC2016 # ${CLAUDE_PLUGIN_ROOT} is the literal text being replaced.
    sed -e 's|\${CLAUDE_PLUGIN_ROOT}|'"$esc"'|g' -e 's|dt:\([a-z]\)|dt-\1|g' "$1"
}
rewrite_tree() {
    find "$1" -type f | while IFS= read -r file; do
        # Written back over the original, so its mode (the shipped scripts) survives.
        rewrite "$file" >"$file.dt-tmp"
        cat "$file.dt-tmp" >"$file"
        rm "$file.dt-tmp"
    done
}

rm -rf "$home"
mkdir -p "$(dirname "$home")"
cp -R "$src" "$home"
rm "$home/install.sh" # it installs from the plugin, and the rewrite would mangle its own patterns
rewrite_tree "$home"
: >"$home/$marker"

mkdir -p "$skills_dir"
for skill in "$home"/skills/*/; do
    name=$(basename "$skill")
    target=$skills_dir/dt-$name
    rm -rf "$target"
    cp -R "$skill" "$target"
    sed "s|^name: $name\$|name: dt-$name|" "$skill/SKILL.md" >"$target/SKILL.md"
    : >"$target/$marker"
done
echo "install: skills dt-* in $skills_dir"

[ -n "$agents_dir" ] || {
    echo "install: no subagents for '$harness'; the skills run their planner and reviewer on a general agent"
    exit 0
}
mkdir -p "$agents_dir"
for agent in "$home"/agents/*.md; do
    name=$(basename "$agent" .md)
    target=$agents_dir/dt-$name.md
    head=$(awk 'NR == 1 { next } /^---$/ { exit } { print }' "$agent")
    description=$(printf '%s\n' "$head" | sed -n 's/^description: //p')
    tools=$(printf '%s\n' "$head" | sed -n 's/^tools: //p')
    {
        echo '---'
        echo "description: $description"
        echo 'mode: subagent'
        # Claude Code's tool list becomes OpenCode permissions: what the agent may not do is denied.
        case $tools in *Edit* | *Write*) edit=allow ;; *) edit=deny ;; esac
        case $tools in *Bash*) bash=allow ;; *) bash=deny ;; esac
        echo 'permission:'
        echo "    edit: $edit"
        echo "    bash: $bash"
        echo '---'
        awk 'NR == 1 { next } f { print } /^---$/ { f = 1 }' "$agent"
    } >"$target"
    : >"$target.$marker"
done
echo "install: subagents dt-* in $agents_dir"
