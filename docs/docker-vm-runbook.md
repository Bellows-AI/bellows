# Docker executor on a dedicated VM

One driver with `EXECUTOR=docker` on its own Linux VM, against a remote board and gateway: kubernetes stays the primary executor, and this is the supported production shape for docker.

| Concern | Code | Test |
| --- | --- | --- |
| The driver image: `factory-driver`, the `runtime` stage, `node driver/dist/index.js` | `docker/driver.Dockerfile` | `driver/test/docker-vm-docs.test.ts` |
| Board and credential: `JOB_BOARD_URL`, `DRIVER_CREDENTIAL_FILE` (re-read on every call), `GATEWAY_URL` | `driver/src/config.ts`, `driver/src/board-credential.ts` | `driver/test/config.test.ts`, `driver/test/board-credential.test.ts` |
| Gate server bind and the URL runners reach it by (the bound port is appended) | `driver/src/config.ts` › `gateAdvertiseUrlFor`, `driver/src/gates/gates.ts` | `driver/test/config.test.ts`, `driver/test/gates.test.ts` |
| `RUNNER_NETWORK`: each group's supervisor joins the driver's network | `driver/src/docker/docker-group.ts` | `driver/test/config.test.ts` |
| Restore on another VM: a claim continuing a session rebuilds the task volume from the checkpoint | `driver/src/docker/docker-task-volume.ts`, `driver/src/task-restore.ts` | `driver/test/docker-task-volume.test.ts`, `driver/test/task-restore.test.ts` |

## Driver container

The shape `docker-compose.yml` uses: the driver is a container on a user-defined network that its runner groups join, and it advertises its container name.

```bash
docker network create bellows-runners
docker run -d --name bellows-driver --restart unless-stopped --stop-timeout 15 --user root \
  --network bellows-runners -v /var/run/docker.sock:/var/run/docker.sock \
  -v /etc/bellows/driver-credential:/run/secrets/driver-credential:ro \
  -e EXECUTOR=docker -e JOB_BOARD_URL=https://board.example.com -e GATEWAY_URL=https://gateway.example.com \
  -e DRIVER_CREDENTIAL_FILE=/run/secrets/driver-credential -e RUNNER_NETWORK=bellows-runners \
  -e GATE_LISTEN_HOST=0.0.0.0 -e GATE_ADVERTISE_URL=http://bellows-driver \
  -e CLAUDE_EXECUTOR_IMAGE=ghcr.io/bellows-ai/claude-executor:VERSION \
  -e OPENCODE_EXECUTOR_IMAGE=ghcr.io/bellows-ai/opencode-executor:VERSION \
  ghcr.io/bellows-ai/factory-driver:VERSION
```

Replace every `VERSION` with one release: the executor images default to local names a fresh VM lacks. The credential file holds a `drv_` credential an operator issued ([auth.md](auth.md)). `--user root` matches compose: the socket is root-owned.

## Invariants

- **Size the host for twice `DRIVER_CONCURRENCY` agents.** A full driver still starts the first read-only subtask of each task it holds, on that task's slot (`docs/subtasks.md`). Nothing refuses a container for lack of memory: each has its own limit, and the check is the operator's.
- **Publish no port.** `GATE_LISTEN_HOST=0.0.0.0` binds inside the driver container; with no `-p`, only the runner network reaches the gate server, which runs shell commands and whose bind is its access control (`driver/src/config.ts`).
- **One deployment per VM.** The driver holds the host docker socket, which is root on the VM ([security.md](security.md)): nothing else runs there, and no inbound rule exists beyond the operator's shell access.
- **IMDSv2 required, `httpPutResponseHopLimit: 1`**, so no runner container reaches the instance role; the role grants nothing a task needs. Pinned by `driver/test/docker-vm-docs.test.ts`.
- **Egress** is the board, the gateway, the git host and the image registry; model calls go through the gateway, and a runner holds no model credential ([security.md](security.md)).
- **Stated limit: a lost VM loses its attempt's unpushed work.** The checkpoint is written only at finalize (`driver/src/loop/loop-export.ts`), and a claim on another VM restores it only when the claim continues a session (`driver/src/docker/docker-task-volume.ts` › `ensureTaskVolume`). Run the VMs on on-demand capacity, not spot.
