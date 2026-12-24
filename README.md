# Safelight

A private image library on your own machine. One login, no public sign-up.

## 1. Install

Download the latest build from the Releases page. Node is included, so there's nothing else to install.

**Windows:** unzip `Safelight-windows-x64.zip` somewhere like `C:\`, then run `Start Safelight.cmd`. Windows may warn that it's from an unknown publisher, because the build isn't signed.

**Linux:** `sudo tar xzf Safelight-linux-x64.tar.gz -C /opt`, then follow the Linux part of step 4. To try it first, unpack it in your home folder and run `./safelight/start.sh`.

The first start asks for your username and PIN (6 to 12 digits). Then open http://localhost:4870 on that machine to check it works.

**Updating:** stop Safelight, then unpack the new version over the old folder. Your images and login are in `data`, which isn't part of the download, so they stay. Copy the `data` folder first: a newer version may upgrade it, and an older Safelight can't use it afterwards.

## 2. Reach it from anywhere

Safelight only listens on the server itself, so nothing is exposed until you do this.

### Tailscale (recommended)

Only devices signed in to your own Tailscale account can load even the login page. No router ports to open.

1. Install Tailscale on the server and sign in.
2. Install the Tailscale app on your phone and sign in to the same account.
3. On the server run `tailscale serve --bg 4870`. If it asks you to turn on HTTPS, follow the link it prints.
4. Open the `https://...ts.net` address it prints on your phone.

`--bg` keeps it running after a restart. If something else on that machine already uses Tailscale Serve on the normal port, add `--https=8443`.
Use `serve`, not `funnel`: Funnel puts it on the public internet.

### Cloudflare Tunnel (works on devices without Tailscale)

Point a tunnel hostname on your domain at `http://localhost:4870`. Anyone can then reach the login page, so also put a Cloudflare Access rule for your own email in front, and use a longer PIN. Cloudflare may cap upload size on your plan.

Safelight refuses plain HTTP from anywhere but the server itself.

## 3. Put it on your phone's home screen

iPhone: Safari, Share, Add to Home Screen. Android: Chrome menu, Add to Home screen. Sign in once inside the home-screen version, since it can keep its own login.

## 4. Start it with the machine

**Windows** (PowerShell as administrator, change the folder). Run `Start Safelight.cmd` once first to set your login, then close it:

```powershell
$dir = 'C:\safelight'
$run = New-ScheduledTaskAction -Execute "$dir\node.exe" -Argument 'server.js' -WorkingDirectory $dir
$set = New-ScheduledTaskSettingsSet -ExecutionTimeLimit 0 -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries
Register-ScheduledTask Safelight -Action $run -Trigger (New-ScheduledTaskTrigger -AtStartup) -Settings $set -User 'SYSTEM'
Start-ScheduledTask Safelight
```

**Linux** (a Proxmox VM or container), with Safelight unpacked in `/opt/safelight`:

```
sudo useradd --system safelight
sudo chown -R safelight: /opt/safelight
sudo -u safelight /opt/safelight/change-login.sh
sudo cp /opt/safelight/safelight.service /etc/systemd/system/
sudo systemctl enable --now safelight
```

Tailscale inside an unprivileged Proxmox container needs `/dev/net/tun` passed through; a VM doesn't.

## Albums and sorting

- **Make an album:** Albums, New album, then tick the images you want from the ones already in Safelight.
- **Add more later:** open the album and press Add from Photos. It only shows images that aren't in the album yet. You can also select images in Photos and choose Add to album.
- **Select images:** press Select, or touch and hold an image on a phone. On a computer, Ctrl-click also starts selecting and Shift-click picks everything in between. Select group picks a whole day, month or year.
- **Upload straight into an album:** open it and press Upload new.
- An image can be in several albums and is stored once. Removing it from an album, or deleting the album, keeps the image. Deleting the image removes it everywhere.
- **Sort** by date taken, date added, name or file size, and group dates by day, month or year. Each device remembers its own choice.

## Good to know

- **Forgot the PIN or lost your phone?** Run `Change login.cmd` (Windows) or `change-login.sh` (Linux). It signs out every device.
- **Backups:** stop Safelight and copy the whole `data` folder. That's everything. Nothing else backs up your images.
- **Images aren't encrypted on disk.** Anyone with access to the server's files can open them. Turn on BitLocker or LUKS if that matters.
- **Lockout:** 5 wrong tries from one address waits 15 minutes; 30 wrong tries in total waits an hour. Devices already signed in aren't affected.
- **Sign-in log:** `data/security.log`.
- **Settings** (environment variables): `PORT` (4870), `MAX_MB` per image (80), `DATA_DIR` (`./data`).
- **Formats:** JPEG, PNG, WebP, GIF, AVIF, TIFF, HEIC. The original file is kept untouched, location data included.

## Development

Needs Node.js 22.13 or newer.

```
npm ci
npm run setup
npm start
npm test
```

Every push to `main` tests and builds on Windows and Linux. Publishing a GitHub release does the same and attaches both builds to it. `./package.sh` makes a build for the system you're on.
