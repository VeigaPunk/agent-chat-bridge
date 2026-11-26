# Running it permanently

`npm start` runs the bridge until you close the terminal. To keep it running
on a computer or server that stays on, and to start it again after a reboot or
a crash, use one of the two setups on this page:

- [systemd](#systemd), the service manager of most Linux systems;
- [a container](#container), with Docker or Podman.

Either way the bridge needs only outgoing internet access. It opens no port,
so there is nothing to put behind a firewall or a web server.

## When the bridge stops

The bridge stops with one of three exit codes, and each setup below uses them
to decide whether to start it again:

| Exit code | Meaning | Restarted? |
| --- | --- | --- |
| 0 | Stopped on request (Ctrl-C, or `systemctl stop` / `docker stop`). | No |
| 1 | Unexpected failure. Starting again may help. | Yes |
| 2 | Configuration problem, such as a missing setting or a token the platform rejected. Starting again cannot help until you fix it. | systemd: no. Docker and Podman: a few times, then no. |

If one channel cannot continue (for example, you removed the WhatsApp agent
and its key stopped working), the whole bridge stops, so that you notice.

**If the service stays stopped, read its log.** The last lines name the
problem: which setting is missing or which platform rejected its token. Fix
`.env`, then start it again.

## systemd

The unit file [`deploy/agent-chat-bridge.service`](../deploy/agent-chat-bridge.service)
runs the bridge as its own unprivileged user, with most of the system hidden
from it. Each setting in the file has a comment explaining it.

You need root access (`sudo`) for these steps.

1. **Install Node.js 24 system-wide**, for example from your distribution's
   packages or from [nodejs.org](https://nodejs.org/en/download). The unit
   hides home directories from the service, so a Node.js installed inside
   your home directory (by nvm, fnm and similar tools) cannot be used. Check:

   ```sh
   command -v node
   node --version
   ```

   The unit expects `/usr/bin/node`. If the first command prints another path
   outside `/home`, change `ExecStart=` in the unit file to that path.

2. **Create a user for the service.** It owns nothing and cannot log in:

   ```sh
   sudo useradd --system --no-create-home --shell /usr/sbin/nologin agent-chat-bridge
   ```

3. **Put the code in `/opt/agent-chat-bridge`.** It stays owned by root, so
   the service can read its code but not change it. No `npm ci` is needed:
   the bridge has no dependencies.

   ```sh
   sudo git clone https://github.com/VeigaPunk/agent-chat-bridge.git /opt/agent-chat-bridge
   ```

4. **Write the settings.** Create `.env` from the example, fill it in as in the
   [quick start](../README.md#quick-start), and make it readable by root and
   the service only:

   ```sh
   cd /opt/agent-chat-bridge
   sudo cp .env.example .env
   sudo nano .env
   sudo chown root:agent-chat-bridge .env
   sudo chmod 640 .env
   ```

   Under this unit the history goes to `/var/lib/agent-chat-bridge`, which
   systemd creates for the service. A `DATA_DIR` line in `.env` is ignored.

5. **Install and start the service:**

   ```sh
   sudo cp deploy/agent-chat-bridge.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now agent-chat-bridge
   ```

   `enable` starts it at every boot; `--now` also starts it right away.

6. **Check that it runs**, then send it a message from your chat:

   ```sh
   systemctl status agent-chat-bridge
   journalctl -u agent-chat-bridge -f
   ```

   `journalctl -f` follows the log as it grows; press Ctrl-C to stop watching.
   The log never contains message text, keys or tokens.

Everyday commands:

```sh
sudo systemctl restart agent-chat-bridge   # after changing .env
sudo systemctl stop agent-chat-bridge      # stop it until the next boot
sudo systemctl disable --now agent-chat-bridge   # stop it for good
```

To update, fetch the new code and restart:

```sh
cd /opt/agent-chat-bridge
sudo git pull
sudo systemctl restart agent-chat-bridge
```

If a new version changes the unit file, copy it again and run
`sudo systemctl daemon-reload` before the restart.

## Container

The [`Dockerfile`](../Dockerfile) builds an image from the official Node.js 24
image. It has no build step, runs as the image's non-root `node` user and
keeps history in a volume at `/app/data`. Your `.env` is never copied into the
image ([`.dockerignore`](../.dockerignore) lets in only `package.json` and
`src/`); you pass it when the container starts.

The commands below use `docker`. With Podman, type `podman` instead; the
options are the same.

1. **Write the settings** in `.env` as in the
   [quick start](../README.md#quick-start). Docker reads this file more
   simply than Node.js does: it takes every value literally, so do not put
   quotes around values and do not put comments at the end of a line.

2. **Build the image** from the checkout:

   ```sh
   docker build -t agent-chat-bridge .
   ```

3. **Start the container:**

   ```sh
   docker run -d --name agent-chat-bridge \
     --env-file .env \
     -v agent-chat-bridge-data:/app/data \
     --restart on-failure:5 \
     agent-chat-bridge
   ```

   - `--env-file .env` passes your settings.
   - `-v agent-chat-bridge-data:/app/data` keeps the history in a named volume,
     so it survives when you replace the container.
   - `--restart on-failure:5` starts it again after a failure, at most five
     times. Docker cannot skip exit code 2, so after a configuration problem
     it tries five times and then gives up.

   Docker's own documentation says the `on-failure` policy "doesn't restart
   the container if the daemon restarts", so after a reboot you start it again
   with `docker start agent-chat-bridge`. If you want it back after every
   reboot, use `--restart unless-stopped` instead; the trade-off is that it
   then also restarts, again and again, after a configuration problem, so
   watch the log after every change. See
   [Start containers automatically](https://docs.docker.com/engine/containers/start-containers-automatically/).
   Podman has no always-running service; to start a Podman container at
   boot, let systemd manage it, as described in `man podman-systemd.unit`.

4. **Check that it runs:**

   ```sh
   docker ps -a --filter name=agent-chat-bridge
   docker logs -f agent-chat-bridge
   ```

Everyday commands:

```sh
docker stop agent-chat-bridge    # stop it (exit code 0, not restarted)
docker start agent-chat-bridge   # start it again
```

After changing `.env`, or to update, build again and replace the container.
The volume keeps the history:

```sh
git pull
docker build -t agent-chat-bridge .
docker rm -f agent-chat-bridge
docker run -d --name agent-chat-bridge --env-file .env \
  -v agent-chat-bridge-data:/app/data --restart on-failure:5 agent-chat-bridge
```

The local WhatsApp stand-in (`npm run mock:whatsapp`) is for trying the bridge
with `npm start` on your own machine. Inside a container, `127.0.0.1` means
the container itself, so a bridge in a container cannot reach the stand-in
with the lines it prints.

## Keeping the history safe

The history is plain JSON files, readable by whoever can read the data folder.
Run the bridge on a machine whose disk is encrypted, and keep backups of that
folder as private as the chats themselves. Telegram's developer terms ask for
data at rest to be encrypted; see [Is this allowed?](compliance.md#telegram).
