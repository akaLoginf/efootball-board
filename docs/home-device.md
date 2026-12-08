# Running the board on a home device

ESportsBattle's API is behind Cloudflare, which blocks datacenter IPs such as GitHub Actions. Requests from a home connection get through. So an always-on device at home does the work:

1. Every 10 minutes it builds the board (`src/build-static.js`).
2. It force-pushes the result to the `gh-pages` branch (`src/publish.js`).
3. GitHub Pages serves that branch at https://akaloginf.github.io/efootball-board/.

The device also pulls `main` before each run, so code changes pushed to GitHub go live without touching it.

Any device that stays on and has internet works: a Raspberry Pi, an old laptop or mini PC, or an Android phone on a charger. It needs **Node.js 20+** and **git 2.31+**. One build takes 1–3 minutes of light CPU and a few hundred small HTTP requests. The first build on a new device is slower (about 5–10 minutes) while it downloads H2H history.

## 1. Create a push token (once)

The device needs permission to push to this one repository. Create a **fine-grained personal access token**:

1. Open GitHub → **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. **Repository access:** *Only select repositories* → `efootball-board`.
3. **Permissions → Repository permissions → Contents:** *Read and write*. Nothing else.
4. **Expiration:** your choice. When it expires, publishing stops, so put a reminder in your calendar.
5. Copy the token. You'll paste it into a `.env` file on the device in the next step.

Keep the token only in that `.env` file. It is git-ignored and never leaves the device.

## 2. Set up the device

### Raspberry Pi / any Linux (recommended)

```bash
# Node 20+ (Raspberry Pi OS / Debian: use NodeSource; `apt install nodejs` may be too old)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git

git clone https://github.com/akaLoginf/efootball-board.git ~/efootball-board
cd ~/efootball-board
npm test                                   # quick sanity check

# Token (paste yours after the =)
printf 'GITHUB_TOKEN=' > .env && nano .env && chmod 600 .env

npm run publish:board                      # first build + publish, watch it succeed

# Every 10 minutes, survives reboots, runs without anyone logged in
mkdir -p ~/.config/systemd/user
cp deploy/efootball-board.service deploy/efootball-board.timer ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now efootball-board.timer
sudo loginctl enable-linger "$USER"
```

Check on it:

```bash
systemctl --user list-timers efootball-board.timer     # next run
journalctl --user -u efootball-board -n 30             # last runs' output
```

### Android phone (Termux)

Install **Termux** and **Termux:Boot** from F-Droid (the Play Store builds are outdated). In Android settings, turn off battery optimization for both.

```bash
pkg install -y nodejs git
git clone https://github.com/akaLoginf/efootball-board.git ~/efootball-board
cd ~/efootball-board
printf 'GITHUB_TOKEN=' > .env && nano .env

npm run publish:board                      # first build + publish

# Autostart on boot, with a wake lock so Android doesn't sleep the process
mkdir -p ~/.termux/boot
cat > ~/.termux/boot/efootball-board.sh <<'SH'
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
cd ~/efootball-board && npm run publish:loop >> publish.log 2>&1
SH
chmod +x ~/.termux/boot/efootball-board.sh
~/.termux/boot/efootball-board.sh &        # start now without rebooting
```

Keep the phone on a charger and Wi-Fi.

### Windows laptop / mini PC

Install [Node.js LTS](https://nodejs.org) and [Git for Windows](https://git-scm.com). Then in PowerShell:

```powershell
git clone https://github.com/akaLoginf/efootball-board.git $HOME\efootball-board
cd $HOME\efootball-board
Set-Content .env "GITHUB_TOKEN=<paste token>"
npm run publish:board
schtasks /Create /SC MINUTE /MO 10 /TN efootball-board /TR "cmd /c cd /d %USERPROFILE%\efootball-board && git pull --ff-only -q & node src\publish.js >> publish.log 2>&1"
```

Set the PC's power plan so it never sleeps. If Git for Windows is already signed in to your GitHub account, you can leave out the `.env` token.

### macOS

Same as Linux, without systemd: `npm run publish:loop` inside a `tmux` session, or a `launchd` agent that runs `node src/publish.js` every 600 seconds.

## Settings (`.env`)

| Variable | Default | Meaning |
|---|---|---|
| `GITHUB_TOKEN` | | Fine-grained token from step 1. Not needed if git already has credentials. |
| `PUBLISH_INTERVAL_MIN` | 10 | Loop interval for `publish:loop` |
| `AUTO_UPDATE` | 1 | Pull `main` before each loop run |
| `HORIZON_MIN` | 75 | How far ahead the board lists matches. 120 gives more margin if runs are irregular |
| `H2H_PAGES_PER_SYNC` | 4 | H2H history pages fetched per run until complete. 15 fills history faster |

Any setting from `src/config.js` can also go here.

## When something's wrong

- **The page says "built N minutes ago" in a banner.** The device hasn't published for 45+ minutes. Check that it's on and online, and look at its logs.
- **"Last refresh failed: … Cloudflare challenge".** The device's IP got challenged too (rare on home connections). It recovers on its own; the page keeps the last good board in the meantime.
- **`git push failed: … 403`.** The token expired or lacks *Contents: write*. Create a new one and update `.env`.
- **Two devices.** Don't run two publishers. They'd overwrite each other's results ledger.
