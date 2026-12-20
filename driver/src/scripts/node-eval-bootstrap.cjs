// @ts-check
// Runs a script the driver split across argv (container-scripts.ts, nodeEvalArgv): one argv string
// is capped at MAX_ARG_STRLEN. Direct eval keeps require/module/__dirname as plain `node -e` has them.
// biome-ignore lint/security/noGlobalEval: the script is the driver's own, joined back from argv
eval(process.argv.splice(1).join(''));
