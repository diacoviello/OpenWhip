const { contextBridge, ipcRenderer } = require('electron');

const on = (channel) => (fn) => ipcRenderer.on(channel, (_, data) => fn(data));

contextBridge.exposeInMainWorld('bridge', {
  // ── Overlay (one per display) ──
  whipCrack: () => ipcRenderer.send('whip-crack'),
  setIgnoreMouseEvents: (ignore, opts) => ipcRenderer.send('set-ignore-mouse-events', ignore, opts),
  reportWhipState: (state) => ipcRenderer.send('whip-state', state),
  sendWhipFrame: (flat) => ipcRenderer.send('whip-frame', flat),
  handOffWhip: (state) => ipcRenderer.send('whip-handoff', state),
  onSpawnWhip: on('spawn-whip'),
  onDropRequest: on('drop-request'),
  onDropWhip: on('drop-whip'),
  onReleaseWhip: on('release-whip'),
  onAdoptWhip: on('adopt-whip'),
  onGhost: on('ghost'),
  onLayout: on('layout'),
  onCursor: on('cursor'),
  onLastPhrase: on('last-phrase'),

  // ── Scoreboard window ──
  toggleWhip: () => ipcRenderer.send('toggle-whip'),
  setVolume: (v) => ipcRenderer.send('set-volume', v),
  reportNaturalSize: (size) => ipcRenderer.send('scoreboard-natural-size', size),
  dragStart: (mode) => ipcRenderer.send('scoreboard-drag-start', mode),
  dragEnd: () => ipcRenderer.send('scoreboard-drag-end'),
  onCountUpdate: on('count-update'),
  onWhipState: on('whip-state'),

  // ── Both ──
  onVolumeUpdate: on('volume-update'),
});
