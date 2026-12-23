# OpenWhip

![Whip divider](assets/divider.png)

Sometimes claude code is going too shlow, and you must whip him into shape..

## Install + run

```bash
npm install -g openwhip
openwhip
```

windows and mac supported out of the box, but Linux is a special snowflake so you need to install `xdotool` for keyboard automation

```bash
sudo apt install xdotool
```

## Mac app (Apple Silicon)

Build a standalone `OpenWhip.app` (arm64, for M-series Macs):

```bash
npm install
npm run install:mac   # builds and copies OpenWhip.app into /Applications
# or
npm run build:mac     # writes dist/OpenWhip-<version>-arm64.dmg and .zip
```

OpenWhip lives in the menu bar (no Dock icon). Open it again from Finder/Spotlight to bring it back if hidden.

The first time a whip cracks, macOS asks for permission. Allow both, otherwise the Ctrl-C + message can't be sent:

- **System Settings → Privacy & Security → Accessibility**: enable OpenWhip
- **System Settings → Privacy & Security → Automation**: allow OpenWhip to control System Events

The build is ad-hoc signed (no Apple developer account needed). After rebuilding, macOS may treat it as a new app; if cracks stop typing, remove OpenWhip from the Accessibility list and add it again.

## Controls

- **Grab Whip / Drop Whip** button on the scoreboard (or the tray menu's Show/Hide).
- Whip him 😩💢
- It sends an interrupt (Ctrl-C) and one of many encouraging messages!

### Scoreboard

- **Move:** drag the scoreboard by its background, onto any display.
- **Resize:** drag the grip in the bottom-right corner (the aspect ratio stays fixed).
- Position and size are remembered. Tray menu → **Reset Scoreboard Position & Size** puts it back.

### Multiple displays

The whip works on every connected display. Move the cursor to another screen and the whip follows. A whip that stretches across a screen edge is drawn on both displays. It only bounces off the outer edges of your desktop. Displays can be plugged in or removed while OpenWhip is running.

## Roadmap

- [x] Initial release! 🥳
- [x] Cease and desist letter from Anthropic
- [ ] Crypto miner
- [ ] Logs of how many times you whipped claude so when the robots come we can order people nicely for them
- [ ] Updated whip physics
