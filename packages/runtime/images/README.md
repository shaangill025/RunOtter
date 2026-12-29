# Images of the sandbox

One [Dockerfile](Dockerfile) makes two images. The context is the folder `packages`, and [Dockerfile.dockerignore](Dockerfile.dockerignore) lets only the necessary files into it.

| Target | Use | Named by |
|---|---|---|
| `sandbox` | The commands of the agent and of a verification | `sandbox.image` of the policy, with its digest |
| `sidecar` | The proxy, the question channel, the measurement of the disk, and the archive | The program that makes the `DockerSandbox` |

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
- No `VOLUME` line, also not in a parent image. Docker would make a writable volume with no limit, so the harness refuses such an image.
- The user 1000. Each command has this user. No password and no `sudo` is necessary.

The root file system is read-only. Only `/workspace` and `/tmp` accept a write, and `HOME` is `/tmp`.

## What Docker shows for one container of the port

- **Keeper:** has the full volume and never starts. Its fixed name prevents a second container for the same run and purpose.
- **Agent container:** starts at the first command. It mounts only parts of the volume: the worktree, each protected path as read-only, an empty file or folder on each masked path, and each folder above them.
- **Meter:** measures the size of the files each second, and the free space of Docker four times each second. If a measurement needs more than 5 seconds, has an error, or does not come, the container stops. The meter has the full volume as read-only, no network, and the process namespace of the agent container, so that it sees files with no name that a thread has open or mapped. The agent sees its processes and cannot stop them. Its program is Perl, which the base image of the `sidecar` image has.
- **Sidecar and networks:** only if the policy permits a host, or if somebody answers questions. If not, the agent container has no network.
- **Reader:** exists only while the harness reads the archive.

Each object has the labels `runotter.installation` and `runotter.run`. The harness finds its objects only with these labels, also after a crash.

## What this does not protect

- **The kernel.** All containers use one kernel. A defect of the kernel or of Docker can open the container.
- **Data that the agent can read.** An agent can send it to each permitted host. The proxy sees the name of the host, and not the content of the connection. The proxy refuses the Git services that it knows by name. It does not know each Git service in the world.
- **The disk.** Docker has no limit for a volume. The meter counts the length or the blocks of all files (the larger sum), each name of a hard link, and 512 bytes for each name. What stays:
  - **Time:** the measurement comes each second and also needs the time to read all names. The agent can go above the limit by the quantity that it writes in this time.
  - **Files that move:** a measurement of a container that operates can miss a file or a folder that moves, or an open file with no name in a chain of short processes. Thus the harness compares the free space of Docker with the last exact measurement. If the lost space can be above the limit, the harness freezes the container, measures exactly, and lets it continue. The smallest step is an eighth of the limit, so the maximum for hidden files is 9/8 × `disk_mb`, and what the agent writes in the time of one measurement. Two things are not in this number: space that a different program makes free at the same time, and a sparse file, which has a length and no blocks. The limit of the archive finds the sparse file.
  - **Very many names:** the 5 seconds are also the limit for the time to read all names. A worktree for which this needs more time cannot operate.
  - **Files in a socket:** a process can send an open file through a Unix socket, delete it, and close it. No measurement sees this file until a process receives it. The kernel permits about 4,096 such files (the limit for open files), and one file cannot be larger than `disk_mb`. Thus the maximum is 4,096 × `disk_mb`, and in practice the free space of the disk.
  - **After a stop for the disk limit:** the archive has the same limit. If the files are still above it, the run fails and the work of this session is lost for the run. No part of the files is given, because a part could look complete. The Docker volume has the files until the harness removes it, and the message has its name.
  - **The last control:** the container stops if Docker has less than 1 GiB of free space. After the stop, the space of files with no name is free again. This control is for all of Docker, so other programs can also cause the stop.
- **A path of more than about 4,000 bytes.** The container continues, but Docker silently leaves such a file out of the archive. The harness compares the number of names. If they are different, the run fails and the work of this session is lost for the run. The message has the name of the volume.
- **The files in `/tmp`.** If a process of the agent stays after three tries to end it, the container starts again. Then `/tmp` is empty. `/workspace` stays.
- **A program that stops all processes again and again** (`kill -STOP -1`). It can also stop the command of the harness that ends it. Docker then gives no answer for 60 seconds, and the session ends. This has an effect only on its own run.
- **A session that starts before the archive is read.** The harness examines only at the start of the archive that no other container of the run operates. The caller must read the archive to its end before it opens the next session on the same volume. If not, the files can change while they are read.
- **A crash of the harness.** Docker can still execute the last requests of the process that crashed. A recovery waits until no new object came for 4 seconds, with a limit of 2 minutes. If Docker needs more than 4 seconds between two objects, the next `list` shows the late object.
- **The Docker socket.** The harness itself uses it, and a program with this socket controls the computer. No container gets it.
- **The meaning of an exit code.** The code comes from outside, but a program can stop with code 0 after a failure.
- **A file that the agent made with an excluded name.** A mask hides the files of the start commit. A new `.env` of the agent is visible to the agent in its next session.
- **Different capital letters.** A protected or masked path that the start commit has with different letters, for example `.GitHub/Workflows`, has the same protection. A new name, for example `.HARNESS`, is a different folder in the volume. The sandbox permits it, and the diff guard must refuse it. A new mask for a volume that exists applies only to the exact name. The agent can also read the content through a hard link that it made before the mask.
- **Not tested:** Windows, IPv6 with a network that has it, rootless Docker, and Docker versions before 28. The driver stops with an error if the daemon does not have the limits that it needs. IPv6 is off in each network of the harness.
