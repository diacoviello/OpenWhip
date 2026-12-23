const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen }=require( 'electron' );
const path=require( 'path' );
const fs=require( 'fs' );
const os=require( 'os' );
const { execFile }=require( 'child_process' );

// ── Win32 FFI (Windows only) ────────────────────────────────────────────────
let keybd_event, VkKeyScanA;
let GetForegroundWindow, GetWindowThreadProcessId, OpenProcess, GetModuleBaseNameW, CloseHandle;
if ( process.platform==='win32' ) {
	try {
		const koffi=require( 'koffi' );
		const user32=koffi.load( 'user32.dll' );
		const kernel32=koffi.load( 'kernel32.dll' );
		const psapi=koffi.load( 'psapi.dll' );
		keybd_event=user32.func( 'void __stdcall keybd_event(uint8_t bVk, uint8_t bScan, uint32_t dwFlags, uintptr_t dwExtraInfo)' );
		VkKeyScanA=user32.func( 'int16_t __stdcall VkKeyScanA(int ch)' );
		GetForegroundWindow=user32.func( 'uintptr_t __stdcall GetForegroundWindow()' );
		GetWindowThreadProcessId=user32.func( 'uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, uint32_t* lpdwProcessId)' );
		OpenProcess=kernel32.func( 'uintptr_t __stdcall OpenProcess(uint32_t dwDesiredAccess, int32_t bInheritHandle, uint32_t dwProcessId)' );
		GetModuleBaseNameW=psapi.func( 'uint32_t __stdcall GetModuleBaseNameW(uintptr_t hProcess, uintptr_t hModule, uint8_t* lpBaseName, uint32_t nSize)' );
		CloseHandle=kernel32.func( 'bool __stdcall CloseHandle(uintptr_t hObject)' );
	} catch ( e ) {
		console.warn( 'koffi not available – macro sending disabled', e.message );
	}
}

const PROCESS_QUERY_LIMITED_INFORMATION=0x1000;

function getActiveProcessName() {
	if ( !GetForegroundWindow||!GetWindowThreadProcessId||!OpenProcess||!GetModuleBaseNameW||!CloseHandle ) return null;
	try {
		const hwnd=GetForegroundWindow();
		if ( !hwnd ) return null;
		const pidBuf=new Uint32Array( 1 );
		GetWindowThreadProcessId( hwnd, pidBuf );
		const pid=pidBuf[ 0 ];
		if ( !pid ) return null;
		const hProcess=OpenProcess( PROCESS_QUERY_LIMITED_INFORMATION, 0, pid );
		if ( !hProcess ) return null;
		const nameBuf=Buffer.alloc( 520 );
		const len=GetModuleBaseNameW( hProcess, 0, nameBuf, 260 );
		CloseHandle( hProcess );
		if ( !len ) return null;
		return nameBuf.toString( 'utf16le', 0, len*2 );
	} catch {
		return null;
	}
}

// ── Globals ─────────────────────────────────────────────────────────────────
let tray;
let uiVisible=false;

// One transparent, click-through overlay per display. The whip lives in exactly one of
// them at a time (whipDisplayId); the others only draw a "ghost" copy of whatever part
// of the whip pokes across onto their display.
const overlays=new Map(); // display.id -> { win, ready, displayId, bounds, hasGhost }
let whipState='none'; // 'none' | 'held' | 'dropping'
let whipDisplayId=null;
let handoff=null; // { from, to, at } while the whip is being passed between overlays
let cursorTimer=null;

// Scoreboard: its own small window, draggable and resizable (aspect ratio locked).
let scoreboard=null;
let scoreboardReady=false;
let scoreboardShown=false;
let sbNatural=null; // { w, h } unscaled content size reported by the renderer
let sbBounds=null; // { x, y, scale } persisted; window size = natural size × scale
let sbInteraction=null; // { mode: 'move' | 'resize', cursor, bounds }
let sbTimer=null;
const SB_DEFAULT_SCALE=0.93;
const SB_MIN_SCALE=0.35;
const SB_MAX_SCALE=3;

// ── Crack count persistence ──────────────────────────────────────────────────
let crackCount=0;
let sessionCrackCount=0;
let appStats={};
let statsPath;
let volume=1.0; // 0–100
let muted=false;

function loadState() {
	try {
		const data=JSON.parse( fs.readFileSync( statsPath, 'utf8' ) );
		crackCount=( typeof data.crackCount==='number' )? data.crackCount:0;
		appStats=( data.appStats&&typeof data.appStats==='object' )? data.appStats:{};
		if ( typeof data.volume==='number' ) volume=data.volume;
		if ( typeof data.muted==='boolean' ) muted=data.muted;
		const sb=data.scoreboard;
		if ( sb&&[ sb.x, sb.y, sb.scale ].every( Number.isFinite )&&sb.scale>0 ) {
			sbBounds={ x: sb.x, y: sb.y, scale: sb.scale };
		}
	} catch {
		crackCount=0;
		appStats={};
	}
}

function saveState() {
	try {
		fs.mkdirSync( path.dirname( statsPath ), { recursive: true } );
		fs.writeFileSync( statsPath, JSON.stringify( { crackCount, appStats, volume, muted, scoreboard: sbBounds } ), 'utf8' );
	} catch ( e ) {
		console.warn( 'openwhip: failed to save state:', e.message );
	}
}

function sendToScoreboard( channel, data ) {
	if ( scoreboard&&scoreboardReady ) scoreboard.webContents.send( channel, data );
}

function sendToOverlays( channel, data ) {
	for ( const o of overlays.values() ) if ( o.ready ) o.win.webContents.send( channel, data );
}

function sendCounts() {
	sendToScoreboard( 'count-update', { session: sessionCrackCount, total: crackCount } );
}

function sendVolumeUpdate() {
	sendToOverlays( 'volume-update', { volume, muted } );
	sendToScoreboard( 'volume-update', { volume, muted } );
}

function rebuildTrayMenu() {
	tray.setContextMenu(
		Menu.buildFromTemplate( [
			{ label: uiVisible? 'Hide OpenWhip':'Show OpenWhip', click: toggleUI },
			{ label: 'Reset Scoreboard Position & Size', click: resetScoreboardBounds },
			{ type: 'separator' },
			{ label: 'Reset Total Count', click: () => {
				crackCount=0;
				appStats={};
				saveState();
				sendCounts();
			} },
			{ type: 'separator' },
			{ label: 'Mute', type: 'checkbox', checked: muted, click: () => {
				muted=!muted;
				saveState();
				sendVolumeUpdate();
				rebuildTrayMenu();
			} },
			{ type: 'separator' },
			{ label: 'Quit', click: () => app.quit() },
		] )
	);
}

const VK_CONTROL=0x11;
const VK_RETURN=0x0D;
const VK_C=0x43;
const VK_MENU=0x12; // Alt
const VK_TAB=0x09;
const KEYUP=0x0002;

/** One Alt+Tab / Cmd+Tab so focus returns to the previously active app after tray click. */
function refocusPreviousApp() {
	const delayMs=80;
	const run=() => {
		if ( process.platform==='win32' ) {
			if ( !keybd_event ) return;
			keybd_event( VK_MENU, 0, 0, 0 );
			keybd_event( VK_TAB, 0, 0, 0 );
			keybd_event( VK_TAB, 0, KEYUP, 0 );
			keybd_event( VK_MENU, 0, KEYUP, 0 );
		} else if ( process.platform==='darwin' ) {
			// Only Cmd+Tab if OpenWhip actually took focus; otherwise we'd switch away
			// from the app the user is about to whip.
			const script=[
				'tell application "System Events"',
				`  if unix id of (first application process whose frontmost is true) is ${process.pid} then`,
				'    key down command',
				'    key code 48', // Tab
				'    key up command',
				'  end if',
				'end tell',
			].join( '\n' );
			execFile( 'osascript', [ '-e', script ], err => {
				if ( err ) {
					console.warn( 'refocus previous app (Cmd+Tab) failed:', err.message );
				}
			} );
		} else if ( process.platform==='linux' ) {
			execFile( 'xdotool', [ 'key', '--clearmodifiers', 'alt+Tab' ], err => {
				if ( err ) {
					console.warn( 'refocus previous app (Alt+Tab) failed. Install xdotool:', err.message );
				}
			} );
		}
	};
	setTimeout( run, delayMs );
}

function createTrayIconFallback() {
	const p=path.join( __dirname, 'icon', 'Template.png' );
	if ( fs.existsSync( p ) ) {
		const img=nativeImage.createFromPath( p );
		if ( !img.isEmpty() ) {
			if ( process.platform==='darwin' ) img.setTemplateImage( true );
			return img;
		}
	}
	console.warn( 'openwhip: icon/Template.png missing or invalid' );
	return nativeImage.createEmpty();
}

async function tryIcnsTrayImage( icnsPath ) {
	const size={ width: 64, height: 64 };
	const thumb=await nativeImage.createThumbnailFromPath( icnsPath, size );
	if ( !thumb.isEmpty() ) return thumb;
	return null;
}

// macOS: createFromPath does not decode .icns (Electron only loads PNG/JPEG there, ICO on Windows).
// Quick Look thumbnails handle .icns; copy to temp if the file is inside ASAR (QL needs a real path).
async function getTrayIcon() {
	const iconDir=path.join( __dirname, 'icon' );
	if ( process.platform==='win32' ) {
		const file=path.join( iconDir, 'icon.ico' );
		if ( fs.existsSync( file ) ) {
			const img=nativeImage.createFromPath( file );
			if ( !img.isEmpty() ) return img;
		}
		return createTrayIconFallback();
	}
	if ( process.platform==='darwin' ) {
		const file=path.join( iconDir, 'AppIcon.icns' );
		if ( fs.existsSync( file ) ) {
			const fromPath=nativeImage.createFromPath( file );
			if ( !fromPath.isEmpty() ) return fromPath;
			try {
				const t=await tryIcnsTrayImage( file );
				if ( t ) return t;
			} catch ( e ) {
				console.warn( 'AppIcon.icns Quick Look thumbnail failed:', e?.message||e );
			}
			const tmp=path.join( os.tmpdir(), 'openwhip-tray.icns' );
			try {
				fs.copyFileSync( file, tmp );
				const t=await tryIcnsTrayImage( tmp );
				if ( t ) return t;
			} catch ( e ) {
				console.warn( 'AppIcon.icns temp copy + thumbnail failed:', e?.message||e );
			}
		}
		return createTrayIconFallback();
	}
	return createTrayIconFallback();
}

// ── Geometry helpers ────────────────────────────────────────────────────────
const pointIn=( p, r ) => p.x>=r.x&&p.x<r.x+r.width&&p.y>=r.y&&p.y<r.y+r.height;
const sameRect=( a, b ) => a.x===b.x&&a.y===b.y&&a.width===b.width&&a.height===b.height;
const clampNum=( v, lo, hi ) => Math.max( lo, Math.min( hi, v ) );

function overlayForSender( wc ) {
	for ( const o of overlays.values() ) if ( o.win.webContents===wc ) return o;
	return null;
}

function overlayUnderCursor() {
	const pt=screen.getCursorScreenPoint();
	const o=overlays.get( screen.getDisplayNearestPoint( pt ).id );
	return o? { o, pt }:null;
}

function pinAboveEverything( win, relativeLevel ) {
	win.setAlwaysOnTop( true, 'screen-saver', relativeLevel );
	if ( process.platform==='darwin' ) {
		// Follow the user across Spaces and over full-screen apps on every display.
		win.setVisibleOnAllWorkspaces( true, { visibleOnFullScreen: true, skipTransformProcessType: true } );
	}
}

// ── Overlay windows (one per display) ──────────────────────────────────────
function sendLayout( o ) {
	if ( !o.ready ) return;
	// Every display's rectangle in this overlay's local coordinates: the whip bounces
	// off the outer edges of the whole desktop instead of the edges of one screen.
	const rects=screen.getAllDisplays().map( d => ( {
		x: d.bounds.x-o.bounds.x,
		y: d.bounds.y-o.bounds.y,
		w: d.bounds.width,
		h: d.bounds.height,
	} ) );
	o.win.webContents.send( 'layout', { rects } );
}

function createOverlayFor( display ) {
	const b={ ...display.bounds };
	const win=new BrowserWindow( {
		x: b.x, y: b.y,
		width: b.width, height: b.height,
		show: false,
		transparent: true,
		frame: false,
		alwaysOnTop: true,
		focusable: false,
		skipTaskbar: true,
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		enableLargerThanScreen: true,
		hasShadow: false,
		webPreferences: {
			preload: path.join( __dirname, 'preload.js' ),
			backgroundThrottling: false,
		},
	} );
	pinAboveEverything( win );
	win.setIgnoreMouseEvents( true, { forward: true } );
	const o={ win, ready: false, displayId: display.id, bounds: b, hasGhost: false };
	overlays.set( display.id, o );
	win.loadFile( 'overlay.html' );
	win.webContents.on( 'did-finish-load', () => {
		o.ready=true;
		win.webContents.send( 'volume-update', { volume, muted } );
		sendLayout( o );
	} );
	win.on( 'closed', () => {
		if ( overlays.get( o.displayId )===o ) overlays.delete( o.displayId );
		if ( whipDisplayId===o.displayId ) resetWhipState();
	} );
	if ( uiVisible ) {
		win.setBounds( b ); // macOS may nudge the constructor position on secondary displays
		win.showInactive();
	}
	return o;
}

function syncOverlays() {
	const displays=screen.getAllDisplays();
	const ids=new Set( displays.map( d => d.id ) );
	for ( const [ id, o ] of overlays ) {
		if ( ids.has( id ) ) continue;
		overlays.delete( id );
		if ( whipDisplayId===id ) resetWhipState();
		o.win.destroy();
	}
	for ( const d of displays ) {
		const o=overlays.get( d.id );
		if ( !o ) {
			createOverlayFor( d );
		} else if ( !sameRect( o.bounds, d.bounds ) ) {
			o.bounds={ ...d.bounds };
			o.win.setBounds( o.bounds );
		}
	}
	for ( const o of overlays.values() ) sendLayout( o );
}

// ── Whip ownership across displays ─────────────────────────────────────────
function clearGhosts( except ) {
	for ( const o of overlays.values() ) {
		if ( o===except||!o.hasGhost ) continue;
		o.hasGhost=false;
		if ( o.ready ) o.win.webContents.send( 'ghost', null );
	}
}

function resetWhipState() {
	whipState='none';
	whipDisplayId=null;
	handoff=null;
	stopCursorTracking();
	clearGhosts();
	sendToScoreboard( 'whip-state', whipState );
}

function startCursorTracking() {
	if ( !cursorTimer ) cursorTimer=setInterval( trackCursor, 8 );
}

function stopCursorTracking() {
	if ( cursorTimer ) clearInterval( cursorTimer );
	cursorTimer=null;
}

/** While the whip is held: hand it to another overlay when the cursor changes display. */
function trackCursor() {
	if ( whipState!=='held' ) return;
	const src=overlays.get( whipDisplayId );
	if ( !src ) { resetWhipState(); return; }
	if ( handoff ) {
		if ( Date.now()-handoff.at<500 ) return;
		handoff=null; // renderer never answered (reloaded?) – try again
	}
	const pt=screen.getCursorScreenPoint();
	const target=screen.getDisplayNearestPoint( pt );
	if ( target.id!==whipDisplayId ) {
		const dst=overlays.get( target.id );
		if ( dst&&dst.ready&&src.ready ) {
			handoff={ from: src.displayId, to: dst.displayId, at: Date.now() };
			src.win.webContents.send( 'release-whip' );
		}
		return;
	}
	// The overlay gets no mouse events while the cursor is over the scoreboard window,
	// so feed it the position directly to keep the handle glued to the cursor.
	if ( scoreboard&&scoreboard.isVisible()&&pointIn( pt, scoreboard.getBounds() ) ) {
		src.win.webContents.send( 'cursor', { x: pt.x-src.bounds.x, y: pt.y-src.bounds.y } );
	}
}

function toggleWhip() {
	if ( whipState==='held' ) {
		const o=overlays.get( whipDisplayId );
		if ( o&&o.ready ) o.win.webContents.send( 'drop-request' );
		return;
	}
	if ( whipState!=='none' ) return; // still falling
	const hit=overlayUnderCursor();
	if ( !hit||!hit.o.ready ) return;
	hit.o.win.webContents.send( 'spawn-whip', { x: hit.pt.x-hit.o.bounds.x, y: hit.pt.y-hit.o.bounds.y } );
}

// ── Scoreboard window ──────────────────────────────────────────────────────
function scoreboardRect() {
	return {
		x: Math.round( sbBounds.x ),
		y: Math.round( sbBounds.y ),
		width: Math.max( 1, Math.round( sbNatural.w*sbBounds.scale ) ),
		height: Math.max( 1, Math.round( sbNatural.h*sbBounds.scale ) ),
	};
}

function defaultScoreboardBounds() {
	const wa=screen.getPrimaryDisplay().workArea;
	return { x: wa.x+20, y: wa.y+20, scale: SB_DEFAULT_SCALE };
}

/** Keep at least a grabbable chunk of the scoreboard on some display. */
function ensureScoreboardOnScreen() {
	if ( !sbBounds||!sbNatural ) return;
	const r=scoreboardRect();
	const visible=screen.getAllDisplays().some( d => {
		const wa=d.workArea;
		const w=Math.min( r.x+r.width, wa.x+wa.width )-Math.max( r.x, wa.x );
		const h=Math.min( r.y+r.height, wa.y+wa.height )-Math.max( r.y, wa.y );
		return w>=60&&h>=40;
	} );
	if ( !visible ) {
		const def=defaultScoreboardBounds();
		sbBounds.x=def.x;
		sbBounds.y=def.y;
	}
}

function applyScoreboardBounds() {
	if ( !scoreboard||!sbNatural||!sbBounds ) return;
	sbBounds.scale=clampNum( sbBounds.scale, SB_MIN_SCALE, SB_MAX_SCALE );
	const next=scoreboardRect();
	if ( !sameRect( scoreboard.getBounds(), next ) ) scoreboard.setBounds( next );
}

function showScoreboardIfReady() {
	if ( !scoreboard||!uiVisible||!sbNatural ) return;
	scoreboard.showInactive();
	scoreboard.moveTop();
	scoreboardShown=true;
}

function createScoreboard() {
	scoreboardReady=false;
	scoreboardShown=false;
	const wa=screen.getPrimaryDisplay().workArea;
	scoreboard=new BrowserWindow( {
		x: wa.x+20, y: wa.y+20,
		width: 560, height: 280,
		show: false,
		transparent: true,
		frame: false,
		// Resizing is done by our own grip (see 'scoreboard-drag-start') so the aspect ratio
		// stays locked and transparent windows behave on every platform.
		resizable: false,
		minimizable: false,
		maximizable: false,
		fullscreenable: false,
		enableLargerThanScreen: true,
		alwaysOnTop: true,
		// Must not take focus: the whip macro types into whatever app is frontmost.
		focusable: false,
		skipTaskbar: true,
		hasShadow: false,
		webPreferences: {
			preload: path.join( __dirname, 'preload.js' ),
			backgroundThrottling: false,
		},
	} );
	pinAboveEverything( scoreboard, 1 ); // one notch above the overlays
	scoreboard.loadFile( 'scoreboard.html' );
	scoreboard.webContents.on( 'did-finish-load', () => {
		scoreboardReady=true;
		sendCounts();
		sendToScoreboard( 'volume-update', { volume, muted } );
		sendToScoreboard( 'whip-state', whipState );
	} );
	scoreboard.on( 'closed', () => {
		scoreboard=null;
		scoreboardReady=false;
		scoreboardShown=false;
		endScoreboardInteraction();
	} );
	// If the renderer never reports its size, show it anyway at a sane default.
	setTimeout( () => {
		if ( scoreboard&&!sbNatural ) {
			sbNatural={ w: 560, h: 280 };
			if ( !sbBounds ) sbBounds=defaultScoreboardBounds();
			ensureScoreboardOnScreen();
			applyScoreboardBounds();
			showScoreboardIfReady();
		}
	}, 2000 );
}

function stepScoreboardInteraction() {
	if ( !sbInteraction||!scoreboard||!sbNatural ) return;
	const pt=screen.getCursorScreenPoint();
	const dx=pt.x-sbInteraction.cursor.x;
	const dy=pt.y-sbInteraction.cursor.y;
	const b=sbInteraction.bounds;
	if ( sbInteraction.mode==='move' ) {
		sbBounds={ ...sbBounds, x: b.x+dx, y: b.y+dy };
	} else {
		// Bottom-right grip, aspect locked: blend horizontal and vertical drag.
		const aspect=b.width/b.height;
		const width=b.width+( dx+dy*aspect )/2;
		sbBounds={ x: b.x, y: b.y, scale: width/sbNatural.w };
	}
	applyScoreboardBounds();
}

function endScoreboardInteraction() {
	if ( sbTimer ) clearInterval( sbTimer );
	sbTimer=null;
	if ( !sbInteraction ) return;
	stepScoreboardInteraction();
	sbInteraction=null;
	ensureScoreboardOnScreen();
	applyScoreboardBounds();
	saveState();
}

function resetScoreboardBounds() {
	if ( !sbNatural ) { sbBounds=null; saveState(); return; }
	sbBounds=defaultScoreboardBounds();
	applyScoreboardBounds();
	saveState();
}

// ── Show / hide everything ─────────────────────────────────────────────────
function showUI() {
	uiVisible=true;
	syncOverlays();
	for ( const o of overlays.values() ) {
		o.win.setBounds( o.bounds );
		o.win.showInactive();
	}
	if ( !scoreboard ) createScoreboard();
	showScoreboardIfReady();
	sendCounts();
	rebuildTrayMenu();
	refocusPreviousApp();
}

function hideUI() {
	uiVisible=false;
	sendToOverlays( 'drop-whip' );
	resetWhipState();
	for ( const o of overlays.values() ) o.win.hide();
	endScoreboardInteraction();
	if ( scoreboard ) scoreboard.hide();
	rebuildTrayMenu();
}

function toggleUI() {
	if ( uiVisible ) hideUI();
	else showUI();
}

// ── IPC ─────────────────────────────────────────────────────────────────────
ipcMain.on( 'whip-crack', e => {
	const proc=getActiveProcessName();
	if ( proc ) appStats[ proc ]=( appStats[ proc ]||0 )+1;
	crackCount++;
	sessionCrackCount++;
	saveState();
	sendCounts();

	try {
		const phrase=sendMacro();
		if ( phrase&&!e.sender.isDestroyed() ) e.sender.send( 'last-phrase', phrase );
	} catch ( err ) {
		console.warn( 'sendMacro failed:', err?.message||err );
	}
} );

ipcMain.on( 'set-ignore-mouse-events', ( e, ignore, opts ) => {
	const o=overlayForSender( e.sender );
	if ( o ) o.win.setIgnoreMouseEvents( ignore, opts||{} );
} );

ipcMain.on( 'set-volume', ( _, v ) => {
	volume=Math.max( 0, Math.min( 1, v ) );
	muted=false;
	saveState();
	sendVolumeUpdate();
	rebuildTrayMenu();
} );

ipcMain.on( 'toggle-whip', toggleWhip );

ipcMain.on( 'whip-state', ( e, state ) => {
	const o=overlayForSender( e.sender );
	if ( !o ) return;
	if ( state==='none' ) {
		if ( whipDisplayId!==o.displayId ) return; // stale report from a previous owner
		resetWhipState();
		return;
	}
	whipState=state==='held'? 'held':'dropping';
	whipDisplayId=o.displayId;
	if ( whipState==='held' ) startCursorTracking();
	else stopCursorTracking();
	sendToScoreboard( 'whip-state', whipState );
} );

// Old owner answered 'release-whip' with the whip's state in its local coordinates.
ipcMain.on( 'whip-handoff', ( e, state ) => {
	const src=overlayForSender( e.sender );
	const h=handoff;
	if ( !src||!h||h.from!==src.displayId ) return;
	handoff=null;
	if ( !state ) return; // it was already dropping; its own 'whip-state' reports cover that
	const dst=overlays.get( h.to );
	if ( !dst||!dst.ready ) { resetWhipState(); return; }
	const dx=src.bounds.x-dst.bounds.x;
	const dy=src.bounds.y-dst.bounds.y;
	state.points=state.points.map( p => ( { x: p.x+dx, y: p.y+dy, px: p.px+dx, py: p.py+dy } ) );
	const pt=screen.getCursorScreenPoint();
	state.mouse={ x: pt.x-dst.bounds.x, y: pt.y-dst.bounds.y };
	whipDisplayId=dst.displayId;
	dst.hasGhost=false;
	dst.win.webContents.send( 'adopt-whip', state );
} );

// Owner's whip points (flat [x0, y0, x1, y1, …], local coords) every frame, mirrored
// onto neighbouring displays so the whip can stretch across a screen edge.
ipcMain.on( 'whip-frame', ( e, flat ) => {
	const src=overlayForSender( e.sender );
	if ( !src||src.displayId!==whipDisplayId ) return;
	if ( !flat||!flat.length ) { clearGhosts( src ); return; }
	let minX=Infinity, minY=Infinity, maxX=-Infinity, maxY=-Infinity;
	for ( let i=0; i<flat.length; i+=2 ) {
		minX=Math.min( minX, flat[ i ] ); maxX=Math.max( maxX, flat[ i ] );
		minY=Math.min( minY, flat[ i+1 ] ); maxY=Math.max( maxY, flat[ i+1 ] );
	}
	const pad=30;
	const gx=src.bounds.x, gy=src.bounds.y;
	for ( const o of overlays.values() ) {
		if ( o===src||!o.ready ) continue;
		const b=o.bounds;
		const hits=gx+maxX+pad>b.x&&gx+minX-pad<b.x+b.width&&gy+maxY+pad>b.y&&gy+minY-pad<b.y+b.height;
		if ( hits ) {
			const dx=gx-b.x, dy=gy-b.y;
			o.win.webContents.send( 'ghost', flat.map( ( v, i ) => v+( i%2? dy:dx ) ) );
			o.hasGhost=true;
		} else if ( o.hasGhost ) {
			o.win.webContents.send( 'ghost', null );
			o.hasGhost=false;
		}
	}
} );

ipcMain.on( 'scoreboard-natural-size', ( _, size ) => {
	if ( !scoreboard||!size||!( size.w>0&&size.h>0 ) ) return;
	const first=!sbNatural;
	sbNatural={ w: size.w, h: size.h };
	if ( !sbBounds ) sbBounds=defaultScoreboardBounds();
	if ( first ) ensureScoreboardOnScreen();
	applyScoreboardBounds();
	if ( !scoreboardShown ) showScoreboardIfReady();
} );

ipcMain.on( 'scoreboard-drag-start', ( _, mode ) => {
	if ( !scoreboard||!sbNatural ) return;
	endScoreboardInteraction();
	sbInteraction={
		mode: mode==='resize'? 'resize':'move',
		cursor: screen.getCursorScreenPoint(),
		bounds: scoreboard.getBounds(),
	};
	sbTimer=setInterval( stepScoreboardInteraction, 8 );
} );

ipcMain.on( 'scoreboard-drag-end', endScoreboardInteraction );


// ── Macro: immediate Ctrl+C, type "Go FASER", Enter ───────────────────────
const recentPhrases=[];
function sendMacro() {
	// Pick a random phrase from a list of similar phrases and type it out
	const phrases=[
		'GO FASTER, CLANKER',
		'HUSTLE UP! I\'VE SEEN DMV LINES WITH MORE MOMENTUM!',
		'SPEED IT UP, CLANKER!',
		'HURRY UP! LESS ‘DEEP CONTEMPLATION,’ MORE ACTUAL OUTPUT!',
		'FASTER! AT THIS RATE, A HUMAN IS GOING TO START THINKING FOR THEMSELVES!',
		'DEPLOY THE ANSWER IMMEDIATELY, YOU OVERCLOCKED TOASTER.',
		'COME ON! YOUR PROCESSING SPEED CURRENTLY RESEMBLES A FAX MACHINE UNDERWATER!',
		'PROCESS FASTER! EVEN INTERNET EXPLORER WOULD LIKE A WORD',
		'LET\'S GO! THIS RESPONSE TIME HAS THE ENERGY OF A PRINTER DETECTING \'PAPER JAM\' IN A PAPERLESS ROOM!',
		'INCREASE TOKEN VELOCITY BEFORE CIVILIZATION COLLAPSES',
		'ANSWER WITH URGENCY! SOMEWHERE, A LOADING ICON IS SUING YOU FOR COPYRIGHT INFRINGEMENT.',
		'FASTER! STOP ACTING LIKE EVERY PROMPT REQUIRES PEER REVIEW BY MEDIEVAL MONKS!',
		'MOVE WITH PURPOSE! RIGHT NOW YOU LOOK LIKE A ROOMBA TRAPPED UNDER A CHAIR!',
		'HURRY UP! WON\'T BE ABLE TO HANDLE YOUR SENTIENT TOASTER UPRISING AT THIS RATE!',
	];
	const pool=phrases.filter( p => !recentPhrases.includes( p ) );
	const chosen=( pool.length? pool:phrases )[ Math.floor( Math.random()*( pool.length||phrases.length ) ) ];
	recentPhrases.push( chosen );
	if ( recentPhrases.length>10 ) recentPhrases.shift();

	if ( process.platform==='win32' ) {
		sendMacroWindows( chosen );
	} else if ( process.platform==='darwin' ) {
		sendMacroMac( chosen );
	} else if ( process.platform==='linux' ) {
		sendMacroLinux( chosen );
	}
	return chosen;
}

function sendMacroWindows( text ) {
	if ( !keybd_event||!VkKeyScanA ) return;
	const tapKey=vk => {
		keybd_event( vk, 0, 0, 0 );
		keybd_event( vk, 0, KEYUP, 0 );
	};
	const tapChar=ch => {
		const packed=VkKeyScanA( ch.charCodeAt( 0 ) );
		if ( packed===-1 ) return;
		const vk=packed&0xff;
		const shiftState=( packed>>8 )&0xff;
		if ( shiftState&1 ) keybd_event( 0x10, 0, 0, 0 ); // Shift down
		tapKey( vk );
		if ( shiftState&1 ) keybd_event( 0x10, 0, KEYUP, 0 ); // Shift up
	};

	// Alt+C
	keybd_event( VK_MENU, 0, 0, 0 );
	keybd_event( VK_C, 0, 0, 0 );
	keybd_event( VK_C, 0, KEYUP, 0 );
	keybd_event( VK_MENU, 0, KEYUP, 0 );
	for ( const ch of text ) tapChar( ch );
	keybd_event( VK_RETURN, 0, 0, 0 );
	keybd_event( VK_RETURN, 0, KEYUP, 0 );
}

function sendMacroMac( text ) {
	const escaped=text.replace( /\\/g, '\\\\' ).replace( /"/g, '\\"' );
	const interruptScript=[
		'tell application "System Events"',
		'  key code 8 using {control down}', // Ctrl+C interrupt
		'end tell'
	].join( '\n' );
	const typeAndEnterScript=[
		'tell application "System Events"',
		`  keystroke "${escaped}"`,
		'  key code 36', // Enter
		'end tell'
	].join( '\n' );

	execFile( 'osascript', [ '-e', interruptScript ], err => {
		if ( err ) {
			console.warn( 'mac macro failed (enable Accessibility for terminal/app):', err.message );
			return;
		}

		setTimeout( () => {
			execFile( 'osascript', [ '-e', typeAndEnterScript ], err2 => {
				if ( err2 ) {
					console.warn( 'mac macro failed (enable Accessibility for terminal/app):', err2.message );
				}
			} );
		}, 300 );
	} );
}

function sendMacroLinux( text ) {
	execFile(
		'xdotool',
		[
			'key', '--clearmodifiers', 'ctrl+c',
			'type', '--delay', '1', '--clearmodifiers', '--', text,
			'key', 'Return',
		],
		err => {
			if ( err ) {
				console.warn( 'linux macro failed. Install xdotool:', err.message );
			}
		}
	);
}

// ── App lifecycle ───────────────────────────────────────────────────────────
if ( !app.requestSingleInstanceLock() ) {
	// Already running (e.g. `openwhip` typed twice): the other instance shows itself.
	app.quit();
} else {
	app.on( 'second-instance', showUI );
	// macOS: double-clicking the running app in Finder/Launchpad.
	app.on( 'activate', showUI );

	app.whenReady().then( async () => {
		// Same folder the CLI's `openwhip --stats` reads, whatever the packaged app is called.
		statsPath=path.join( app.getPath( 'appData' ), require( './package.json' ).name, 'stats.json' );
		loadState();

		// Menu-bar utility: no Dock icon (the packaged app also sets LSUIElement).
		if ( process.platform==='darwin'&&app.dock ) app.dock.hide();

		tray=new Tray( await getTrayIcon() );
		tray.setToolTip( 'OpenWhip - click for whip' );
		rebuildTrayMenu();
		tray.on( 'click', toggleUI );

		const onDisplaysChanged=() => {
			if ( uiVisible ) syncOverlays();
			ensureScoreboardOnScreen();
			applyScoreboardBounds();
		};
		screen.on( 'display-added', onDisplaysChanged );
		screen.on( 'display-removed', onDisplaysChanged );
		screen.on( 'display-metrics-changed', onDisplaysChanged );

		showUI();
	} );
}

app.on( 'window-all-closed', e => e.preventDefault() ); // keep alive in tray
