const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, screen }=require( 'electron' );
const path=require( 'path' );
const fs=require( 'fs' );
const os=require( 'os' );
const { execFile }=require( 'child_process' );

// ── Win32 FFI (Windows only) ────────────────────────────────────────────────
let keybd_event, VkKeyScanA;
let GetForegroundWindow, GetWindowThreadProcessId, OpenProcess, QueryFullProcessImageNameW, CloseHandle;
if ( process.platform==='win32' ) {
	try {
		const koffi=require( 'koffi' );
		const user32=koffi.load( 'user32.dll' );
		const kernel32=koffi.load( 'kernel32.dll' );
		keybd_event=user32.func( 'void __stdcall keybd_event(uint8_t bVk, uint8_t bScan, uint32_t dwFlags, uintptr_t dwExtraInfo)' );
		VkKeyScanA=user32.func( 'int16_t __stdcall VkKeyScanA(int ch)' );
		GetForegroundWindow=user32.func( 'uintptr_t __stdcall GetForegroundWindow()' );
		GetWindowThreadProcessId=user32.func( 'uint32_t __stdcall GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t* lpdwProcessId)' );
		OpenProcess=kernel32.func( 'uintptr_t __stdcall OpenProcess(uint32_t dwDesiredAccess, int32_t bInheritHandle, uint32_t dwProcessId)' );
		QueryFullProcessImageNameW=kernel32.func( 'bool __stdcall QueryFullProcessImageNameW(uintptr_t hProcess, uint32_t dwFlags, _Out_ uint8_t* lpExeName, _Inout_ uint32_t* lpdwSize)' );
		CloseHandle=kernel32.func( 'bool __stdcall CloseHandle(uintptr_t hObject)' );
	} catch ( e ) {
		console.warn( 'koffi not available – macro sending disabled', e.message );
	}
}

const PROCESS_QUERY_LIMITED_INFORMATION=0x1000;

function getActiveProcessName() {
	if ( !GetForegroundWindow||!GetWindowThreadProcessId||!OpenProcess||!QueryFullProcessImageNameW||!CloseHandle ) return null;
	try {
		const hwnd=GetForegroundWindow();
		if ( !hwnd ) return null;
		const pidBuf=new Uint32Array( 1 );
		GetWindowThreadProcessId( hwnd, pidBuf );
		const pid=pidBuf[ 0 ];
		if ( !pid ) return null;
		const hProcess=OpenProcess( PROCESS_QUERY_LIMITED_INFORMATION, 0, pid );
		if ( !hProcess ) return null;
		const maxChars=1024;
		const nameBuf=Buffer.alloc( maxChars*2 );
		const len=new Uint32Array( [ maxChars ] );
		const ok=QueryFullProcessImageNameW( hProcess, 0, nameBuf, len );
		CloseHandle( hProcess );
		if ( !ok ) return null;
		return path.win32.basename( nameBuf.toString( 'utf16le', 0, len[ 0 ]*2 ) );
	} catch {
		return null;
	}
}

// Typing into these (taskbar, desktop, Start, Search, Settings) launches or
// changes things in Windows instead of reaching a terminal.
const SHELL_PROCESSES=new Set( [
	'explorer.exe',
	'searchhost.exe',
	'searchapp.exe',
	'startmenuexperiencehost.exe',
	'shellexperiencehost.exe',
	'shellhost.exe',
	'systemsettings.exe',
	'applicationframehost.exe',
	'lockapp.exe',
] );

// ── Globals ─────────────────────────────────────────────────────────────────
let tray, overlay;
let overlayReady=false;
let overlayDisplayId=null;
let followTimer=null;

// ── Crack count persistence ──────────────────────────────────────────────────
let crackCount=0;
let sessionCrackCount=0;
let appStats={};
let statsPath;
let volume=1.0; // 0–100
let muted=false;

function loadCrackCount() {
	try {
		const data=JSON.parse( fs.readFileSync( statsPath, 'utf8' ) );
		crackCount=( typeof data.crackCount==='number' )? data.crackCount:0;
		appStats=( data.appStats&&typeof data.appStats==='object' )? data.appStats:{};
		if ( typeof data.volume==='number' ) volume=data.volume;
		if ( typeof data.muted==='boolean' ) muted=data.muted;
	} catch {
		crackCount=0;
		appStats={};
	}
}

function saveCrackCount() {
	try {
		fs.writeFileSync( statsPath, JSON.stringify( { crackCount, appStats, volume, muted } ), 'utf8' );
	} catch ( e ) {
		console.warn( 'openwhip: failed to save crack count:', e.message );
	}
}

function sendVolumeUpdate() {
	if ( overlay ) overlay.webContents.send( 'volume-update', { volume, muted } );
}

function rebuildTrayMenu() {
	tray.setContextMenu(
		Menu.buildFromTemplate( [
			{ label: 'Reset Total Count', click: () => {
				crackCount=0;
				appStats={};
				saveCrackCount();
				if ( overlay ) overlay.webContents.send( 'count-update', { session: sessionCrackCount, total: 0 } );
			} },
			{ type: 'separator' },
			{ label: 'Mute', type: 'checkbox', checked: muted, click: () => {
				muted=!muted;
				saveCrackCount();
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
			const script=[
				'tell application "System Events"',
				'  key down command',
				'  key code 48', // Tab
				'  key up command',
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

// ── Dev: live-reload overlay when CSS/HTML is edited ─────────────────────────
// Watches the project dir (dev only) and reloads the overlay's renderer on save.
// Lossless: did-finish-load re-sends volume + counts, so stats are restored.
function watchOverlayAssets() {
	if ( app.isPackaged ) return; // never run in a packaged build
	let pending=null;
	try {
		fs.watch( __dirname, ( _event, filename ) => {
			if ( filename!=='overlay.css'&&filename!=='overlay.html' ) return;
			clearTimeout( pending );
			pending=setTimeout( () => {
				if ( overlay&&!overlay.isDestroyed() ) {
					overlay.webContents.reloadIgnoringCache();
				}
			}, 120 ); // debounce editor multi-write/atomic-save
		} );
		console.log( 'openwhip dev: watching overlay.css / overlay.html for live reload' );
	} catch ( e ) {
		console.warn( 'openwhip dev watch failed:', e.message );
	}
}

// ── Overlay window ──────────────────────────────────────────────────────────
function createOverlay() {
	const display=screen.getPrimaryDisplay();
	const { bounds }=display;
	overlayDisplayId=display.id;
	overlay=new BrowserWindow( {
		x: bounds.x, y: bounds.y,
		width: bounds.width, height: bounds.height,
		transparent: true,
		frame: false,
		alwaysOnTop: true,
		focusable: false,
		skipTaskbar: true,
		resizable: false,
		hasShadow: false,
		webPreferences: {
			preload: path.join( __dirname, 'preload.js' ),
		},
	} );
	overlay.setAlwaysOnTop( true, 'screen-saver' );
	overlayReady=false;
	overlay.loadFile( 'overlay.html' );
	overlay.webContents.on( 'did-finish-load', () => {
		setFollowCursor( false ); // a (re)loaded page starts without a whip
		overlayReady=true;
		overlay.webContents.send( 'volume-update', { volume, muted } );
		overlay.webContents.send( 'count-update', { session: sessionCrackCount, total: crackCount } );
		refocusPreviousApp();
	} );
	overlay.on( 'closed', () => {
		setFollowCursor( false );
		overlay=null;
		overlayReady=false;
	} );
}

/**
 * While the whip is held or the scoreboard is dragged, keep the overlay on whichever display has the cursor.
 * One window per display at a time, rather than one spanning them all, because a
 * window has a single scale factor and displays can have different ones.
 */
function followCursor() {
	if ( !overlay||overlay.isDestroyed()||!overlay.isVisible() ) return;
	const cursor=screen.getCursorScreenPoint();
	const { id, bounds }=screen.getDisplayNearestPoint( cursor );
	if ( id===overlayDisplayId ) return;
	overlayDisplayId=id;
	overlay.setBounds( bounds );
	// The first call may be sized with the old display's scale factor.
	overlay.setBounds( bounds );
	overlay.webContents.send( 'display-changed', { x: cursor.x-bounds.x, y: cursor.y-bounds.y } );
}

function setFollowCursor( active ) {
	clearInterval( followTimer );
	followTimer=active? setInterval( followCursor, 16 ):null;
}

function toggleOverlay() {
	if ( overlay&&overlay.isVisible() ) {
		if ( overlayReady ) overlay.webContents.send( 'drop-whip' );
		overlay.hide();
		return;
	}
	if ( !overlay ) createOverlay();
	overlay.show();
	if ( overlayReady ) {
		overlay.webContents.send( 'count-update', { session: sessionCrackCount, total: crackCount } );
		refocusPreviousApp();
	}
}

// ── IPC ─────────────────────────────────────────────────────────────────────
ipcMain.on( 'whip-crack', () => {
	const proc=getActiveProcessName();
	if ( proc ) appStats[ proc ]=( appStats[ proc ]||0 )+1;
	crackCount++;
	sessionCrackCount++;
	saveCrackCount();
	rebuildTrayMenu();
	if ( overlay ) overlay.webContents.send( 'count-update', { session: sessionCrackCount, total: crackCount } );

	try {
		const phrase=sendMacro( proc );
		if ( phrase&&overlay ) overlay.webContents.send( 'last-phrase', phrase );
	} catch ( err ) {
		console.warn( 'sendMacro failed:', err?.message||err );
	}
} );
ipcMain.on( 'follow-cursor', ( _, active ) => setFollowCursor( active ) );
ipcMain.on( 'hide-overlay', () => { if ( overlay ) overlay.hide(); } );
ipcMain.on( 'set-ignore-mouse-events', ( _, ignore, opts ) => {
	if ( overlay ) overlay.setIgnoreMouseEvents( ignore, opts||{} );
} );
ipcMain.on( 'set-volume', ( _, v ) => {
	volume=Math.max( 0, Math.min( 1, v ) );
	muted=false;
	saveCrackCount();
	sendVolumeUpdate();
	rebuildTrayMenu();
} );


// ── Macro: immediate Ctrl+C, type "Go FASER", Enter ───────────────────────
const recentPhrases=[];
function sendMacro( activeProcess ) {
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
		if ( !activeProcess||SHELL_PROCESSES.has( activeProcess.toLowerCase() ) ) {
			console.warn( `openwhip: not typing into ${activeProcess||'unknown window'}; click your terminal, then grab the whip` );
		} else {
			sendMacroWindows( chosen );
		}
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
app.whenReady().then( async () => {
	statsPath=path.join( app.getPath( 'userData' ), 'stats.json' );
	loadCrackCount();
	watchOverlayAssets();

	tray=new Tray( await getTrayIcon() );
	tray.setToolTip( 'OpenWhip - click for whip' );
	rebuildTrayMenu();
	tray.on( 'click', toggleOverlay );
} );

app.on( 'window-all-closed', e => e.preventDefault() ); // keep alive in tray