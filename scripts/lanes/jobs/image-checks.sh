if selected_phase image-checks; then
begin_phase image-checks
# --- The executor images' own check scripts -----------------------------------------------------
#
# docker/<executor>/test.sh pins what the image bakes (entrypoint contract, managed settings, seeding,
# skills paths, tool uid). Nothing else ran them, so claude-executor's drifted from the entrypoint
# unnoticed. They run offline against the images `make runners` builds.

echo
echo '# executor image checks (docker/<executor>/test.sh against the built images)'

image_checks() { # image_checks <claude|opencode> -> the image's own script, one check here
    local cli="$1" log="$work/image-checks-$1.log" failed_checks
    if ! docker image inspect "$cli-executor" >/dev/null 2>&1; then
        bad "$cli-executor image checks" "the $cli-executor image is missing — run make runners"
        return
    fi
    if IMAGE="$cli-executor" bash "docker/$cli-executor/test.sh" >"$log" 2>&1; then
        ok "$cli-executor image checks ($(tail -n 1 "$log" | tr -d '\n'))"
    else
        failed_checks="$(grep -A3 '^FAIL' "$log")"
        bad "$cli-executor image checks" "${failed_checks:0:380}"
    fi
}
claude_image_checks() { image_checks claude; }
opencode_image_checks() { image_checks opencode; }
# Side by side: each script keeps to its own temp directories, unnamed containers and ports the kernel picks.
lane_pair claude_image_checks opencode_image_checks

fi
