# Images of the sandbox

One [Dockerfile](Dockerfile) makes two images. The context is the folder `packages`, and [Dockerfile.dockerignore](Dockerfile.dockerignore) lets only the necessary files into it.

| Target | Use | Named by |
|---|---|---|
| `sandbox` | The commands of the agent and of a verification | `sandbox.image` of the policy, with its digest |
| `sidecar` | The proxy, the question channel, the measurement of the volume, and the archive | The program that makes the `DockerSandbox` |

```bash
docker build --provenance=false --target sandbox -t runotter-sandbox:1 -f packages/runtime/images/Dockerfile packages
docker build --provenance=false --target sidecar -t runotter-sidecar:1 -f packages/runtime/images/Dockerfile packages
docker image inspect --format '{{.Id}}' runotter-sandbox:1 runotter-sidecar:1
```

The last command gives the two digests. The harness uses an image only by its digest, and only if it is on this computer. It never downloads an image during a run. No image is in a registry now.

## An image for a repository

The `sandbox` image has Node, `bash`, and the programs in `/opt/harness`. It has no Git, no package manager except `npm`, and no compiler. A repository that needs more must have an image that starts from the `sandbox` image. Such an image must keep these parts:

- `/opt/harness`, and the command `harness` in `/usr/local/bin`.
- `node`, `bash`, `sh`, and `sleep`. The container starts `sleep` as its first process.
- The empty folders `/workspace` and `/verify`.
- The user 1000. Each command has this user. No password and no `sudo` is necessary.

The root file system is read-only. Only `/workspace` and `/tmp` accept a write, and `HOME` is `/tmp`.

## What Docker shows for one container of the port

- **Keeper:** has the full volume and no network. Its fixed name prevents a second container for the same run and purpose. It measures the volume each second.
- **Agent container:** starts at the first command. It mounts only parts of the volume: the worktree, each protected path as read-only, an empty file or folder on each masked path, and each folder above them.
- **Sidecar and networks:** only if the policy permits a host, or if somebody answers questions. If not, the agent container has no network.
- **Reader:** exists only while the harness reads the archive.

Each object has the labels `runotter.installation` and `runotter.run`. The harness finds its objects only with these labels, also after a crash.

## What this does not protect

- **The kernel.** All containers use one kernel. A defect of the kernel or of Docker can open the container.
- **Data that the agent can read.** An agent can send it to each permitted host. The proxy sees the name of the host, and not the content of the connection. The proxy refuses the Git services that it knows by name. It does not know each Git service in the world.
- **The disk.** Docker has no limit for a volume. The measurement comes each second, so a fast program can go above the limit for a short time. One file has a hard limit of the kernel.
- **The Docker socket.** The harness itself uses it, and a program with this socket controls the computer. No container gets it.
- **The meaning of an exit code.** The code comes from outside, but a program can stop with code 0 after a failure.
- **A file that the agent made with an excluded name.** A mask hides the files of the start commit. A new `.env` of the agent is visible to the agent in its next session.
- **Different capital letters.** `.HARNESS` is a different folder in the volume. The sandbox permits it, and the diff guard must refuse it.
- **Not tested:** Windows, IPv6 with a network that has it, rootless Docker, and Docker versions before 28. The driver stops with an error if the daemon does not have the limits that it needs. IPv6 is off in each network of the harness.
