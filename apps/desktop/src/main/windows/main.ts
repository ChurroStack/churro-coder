import {
  BrowserWindow,
  Notification,
  shell,
  nativeTheme,
  ipcMain,
  app,
  clipboard,
  session,
  nativeImage,
  dialog,
  screen
} from 'electron';
import { join } from 'path';
import { readFileSync, existsSync, writeFileSync, mkdirSync } from 'fs';
import { createIPCHandler } from 'trpc-electron/main';
import { releaseAllForWindow } from '../lib/sub-chat-artifacts/ownership-registry';
import { createAppRouter } from '../lib/trpc/routers';
import { eq } from 'drizzle-orm';
import { getAuthManager, getBaseUrl } from '../index';
import { getDatabase, chats, projects, subChats } from '../lib/db';
import { readMessagesForSubChats } from '../lib/db/messages-table';
import { repairSubChatModeForHydration } from '../lib/sub-chat-mode';
import { registerGitWatcherIPC } from '../lib/git/watcher';
import { hasActiveClaudeSessions, abortAllClaudeSessions } from '../lib/trpc/routers/claude';
import { hasActiveCodexStreams, abortAllCodexStreams } from '../lib/trpc/routers/codex';
import { registerThemeScannerIPC } from '../lib/vscode-theme-scanner';
import {
  previewExternalUrl,
  validateExternalUrl,
  type OpenExternalFailurePayload,
  type OpenExternalFailureReason
} from '../lib/open-external';
import { windowManager } from './window-manager';
import { createWindowDragController } from './window-drag-controller';

// Flag to bypass close confirmation when app.quit() has already been confirmed
let isQuitting = false;

export function setIsQuitting(value: boolean): void {
  isQuitting = value;
}

// Helper to get window from IPC event
function getWindowFromEvent(event: Electron.IpcMainInvokeEvent): BrowserWindow | null {
  const webContents = event.sender;
  const win = BrowserWindow.fromWebContents(webContents);
  return win && !win.isDestroyed() ? win : null;
}

// macOS traffic-light position. Computed to vertically center the lights
// with the dockview tab pills; same value on x so the top-left corner gap
// is symmetric. Used at window creation AND re-applied by the
// `window:reset-traffic-light-position` IPC handler — Electron loses the
// custom position after some renderer-side layout transitions (e.g. system
// views like Settings unmounting), and the renderer pings us to fix it.
const MAC_TRAFFIC_LIGHT_POSITION = { x: 21, y: 21 } as const;
const SHOULD_FORWARD_RENDERER_CONSOLE = !app.isPackaged || process.env.CHURRO_FORWARD_RENDERER_CONSOLE === '1';

// Electron's MessageDetails.level: 0=verbose, 1=info, 2=warning, 3=error
// (see Electron docs / electron.d.ts). Earlier versions of this file used the
// deprecated positional-arg overload and a Chromium-style mapping that swapped
// warn/error/debug — keep this aligned with the documented enum.
function formatConsoleLevel(level: number): 'debug' | 'log' | 'warn' | 'error' {
  switch (level) {
    case 0:
      return 'debug';
    case 2:
      return 'warn';
    case 3:
      return 'error';
    case 1:
    default:
      return 'log';
  }
}

function formatConsoleSuffix(sourceUrl: string, lineNumber: number): string {
  if (sourceUrl) return ` source=${sourceUrl}:${lineNumber}`;
  if (lineNumber > 0) return ` line=${lineNumber}`;
  return '';
}

// Register IPC handlers for window operations (only once)
let ipcHandlersRegistered = false;

function registerIpcHandlers(): void {
  if (ipcHandlersRegistered) return;
  ipcHandlersRegistered = true;

  // App info
  ipcMain.handle('app:version', () => app.getVersion());
  ipcMain.handle('app:isPackaged', () => app.isPackaged);

  // Windows: Frame preference persistence
  ipcMain.handle('window:set-frame-preference', (_event, useNativeFrame: boolean) => {
    try {
      const settingsPath = join(app.getPath('userData'), 'window-settings.json');
      const settingsDir = app.getPath('userData');
      mkdirSync(settingsDir, { recursive: true });
      writeFileSync(settingsPath, JSON.stringify({ useNativeFrame }, null, 2));
      return true;
    } catch (error) {
      console.error('[Main] Failed to save frame preference:', error);
      return false;
    }
  });

  // Windows: Get current window frame state
  ipcMain.handle('window:get-frame-state', () => {
    if (process.platform !== 'win32') return false;
    try {
      const settingsPath = join(app.getPath('userData'), 'window-settings.json');
      if (existsSync(settingsPath)) {
        const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
        return settings.useNativeFrame === true;
      }
      return false; // Default: frameless
    } catch {
      return false;
    }
  });

  // Note: Update checking is now handled by auto-updater module (lib/auto-updater.ts)
  ipcMain.handle('app:set-badge', (event, count: number | null) => {
    const win = getWindowFromEvent(event);
    if (process.platform === 'darwin') {
      app.dock?.setBadge(count ? String(count) : '');
    } else if (process.platform === 'win32' && win) {
      // Windows: Update title with count as fallback
      if (count !== null && count > 0) {
        win.setTitle(`Churro Coder (${count})`);
      } else {
        win.setTitle('Churro Coder');
        win.setOverlayIcon(null, '');
      }
    }
  });

  // Windows: Badge overlay icon
  ipcMain.handle('app:set-badge-icon', (event, imageData: string | null) => {
    const win = getWindowFromEvent(event);
    if (process.platform === 'win32' && win) {
      if (imageData) {
        const image = nativeImage.createFromDataURL(imageData);
        win.setOverlayIcon(image, 'New messages');
      } else {
        win.setOverlayIcon(null, '');
      }
    }
  });

  ipcMain.handle('app:show-notification', (event, options: { title: string; body: string }) => {
    try {
      if (!Notification.isSupported()) {
        console.warn('[Main] Notifications not supported on this system');
        return;
      }

      // On macOS, the app icon is used automatically — no custom icon needed.
      // On Windows, use .ico; on Linux, use .png.
      let icon: Electron.NativeImage | undefined;
      if (process.platform !== 'darwin') {
        const ext = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
        const iconPath = join(__dirname, '../../build', ext);
        icon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined;
      }

      const notification = new Notification({
        title: options.title,
        body: options.body,
        ...(icon && { icon }),
        ...(process.platform === 'win32' && { silent: false })
      });

      notification.on('click', () => {
        const win = getWindowFromEvent(event);
        if (win) {
          if (win.isMinimized()) win.restore();
          win.focus();
        }
      });

      notification.show();
    } catch (error) {
      console.error('[Main] Failed to show notification:', error);
    }
  });

  // API base URL for fetch requests
  ipcMain.handle('app:get-api-base-url', () => getBaseUrl());

  // Window controls - use event.sender to identify window
  ipcMain.handle('window:minimize', (event) => {
    getWindowFromEvent(event)?.minimize();
  });
  ipcMain.handle('window:maximize', (event) => {
    const win = getWindowFromEvent(event);
    if (win?.isMaximized()) {
      win.unmaximize();
    } else {
      win?.maximize();
    }
  });
  ipcMain.handle('window:close', (event) => {
    getWindowFromEvent(event)?.close();
  });
  ipcMain.handle('window:is-maximized', (event) => {
    return getWindowFromEvent(event)?.isMaximized() ?? false;
  });
  ipcMain.handle('window:toggle-fullscreen', (event) => {
    const win = getWindowFromEvent(event);
    if (win) {
      win.setFullScreen(!win.isFullScreen());
    }
  });
  ipcMain.handle('window:is-fullscreen', (event) => {
    return getWindowFromEvent(event)?.isFullScreen() ?? false;
  });

  // Traffic light visibility control (for hybrid native/custom approach)
  ipcMain.handle('window:set-traffic-light-visibility', (event, visible: boolean) => {
    const win = getWindowFromEvent(event);
    if (win && process.platform === 'darwin') {
      // In fullscreen, always show native traffic lights (don't let React hide them)
      if (win.isFullScreen()) {
        win.setWindowButtonVisibility(true);
      } else {
        win.setWindowButtonVisibility(visible);
      }
    }
  });

  // Re-apply the custom traffic-light position. macOS / Electron sometimes
  // resets the lights to their default position after certain renderer
  // layout transitions (notably mounting/unmounting overlay system views
  // like Settings). The renderer calls this when leaving such views to
  // restore the symmetric inset.
  ipcMain.handle('window:reset-traffic-light-position', (event) => {
    const win = getWindowFromEvent(event);
    if (win && process.platform === 'darwin' && !win.isFullScreen()) {
      win.setWindowButtonPosition(MAC_TRAFFIC_LIGHT_POSITION);
    }
  });

  // Zoom controls
  ipcMain.handle('window:zoom-in', (event) => {
    const win = getWindowFromEvent(event);
    if (win) {
      const zoom = win.webContents.getZoomFactor();
      win.webContents.setZoomFactor(Math.min(zoom + 0.1, 3));
    }
  });
  ipcMain.handle('window:zoom-out', (event) => {
    const win = getWindowFromEvent(event);
    if (win) {
      const zoom = win.webContents.getZoomFactor();
      win.webContents.setZoomFactor(Math.max(zoom - 0.1, 0.5));
    }
  });
  ipcMain.handle('window:zoom-reset', (event) => {
    getWindowFromEvent(event)?.webContents.setZoomFactor(1);
  });
  ipcMain.handle('window:get-zoom', (event) => {
    return getWindowFromEvent(event)?.webContents.getZoomFactor() ?? 1;
  });

  // New window - optionally open with specific chat/subchat
  ipcMain.handle('window:new', (_event, options?: { chatId?: string; subChatId?: string; projectId?: string }) => {
    // If chatId specified, check ownership atomically via focusChatOwner
    if (options?.chatId && windowManager.focusChatOwner(options.chatId)) {
      return { blocked: true };
    }

    const win = createWindow(options);

    // Pre-claim the chat for the new window
    if (options?.chatId) {
      windowManager.claimChat(options.chatId, win.id);
    }

    return { blocked: false };
  });

  // Chat ownership — prevent same chat open in multiple windows
  ipcMain.handle('chat:claim', (event, chatId: string) => {
    const win = getWindowFromEvent(event);
    if (!win) return { ok: false, ownerStableId: 'unknown' };
    return windowManager.claimChat(chatId, win.id);
  });

  ipcMain.handle('chat:release', (event, chatId: string) => {
    const win = getWindowFromEvent(event);
    if (!win) return;
    windowManager.releaseChat(chatId, win.id);
  });

  ipcMain.handle('chat:focus-owner', (_event, chatId: string) => {
    return windowManager.focusChatOwner(chatId);
  });

  ipcMain.handle('chat:get-agent-chat-snapshot', (_event, chatId: string) => {
    const db = getDatabase();
    const chat = db.select().from(chats).where(eq(chats.id, chatId)).get();
    if (!chat) return null;

    const chatSubChats = db
      .select()
      .from(subChats)
      .where(eq(subChats.chatId, chatId))
      .orderBy(subChats.createdAt)
      .all();
    const project = db.select().from(projects).where(eq(projects.id, chat.projectId)).get();

    const msgsBySubChat = readMessagesForSubChats(
      db,
      chatSubChats.map((sc) => sc.id)
    );
    const repairedSubChats = chatSubChats.map((row) =>
      repairSubChatModeForHydration(db, { ...row, messages: msgsBySubChat.get(row.id) ?? [] })
    );

    return {
      ...chat,
      createdAt: chat.createdAt ? chat.createdAt.toISOString() : null,
      updatedAt: chat.updatedAt ? chat.updatedAt.toISOString() : null,
      archivedAt: chat.archivedAt ? chat.archivedAt.toISOString() : null,
      subChats: repairedSubChats.map((row) => ({
        ...row,
        messages: msgsBySubChat.get(row.id) ?? [],
        createdAt: row.createdAt ? row.createdAt.toISOString() : null,
        updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null
      })),
      project: project
        ? {
            ...project,
            createdAt: project.createdAt ? project.createdAt.toISOString() : null,
            updatedAt: project.updatedAt ? project.updatedAt.toISOString() : null
          }
        : null
    };
  });

  // Set window title
  ipcMain.handle('window:set-title', (event, title: string) => {
    const win = getWindowFromEvent(event);
    if (win) {
      // Show just the title, or default app name if empty
      win.setTitle(title || 'Churro Coder');
    }
  });

  ipcMain.handle('window:toggle-devtools', (event) => {
    const win = getWindowFromEvent(event);
    if (win) {
      win.webContents.toggleDevTools();
    }
  });

  // Unlock DevTools (hidden feature - 5 clicks on Beta tab)
  ipcMain.handle('window:unlock-devtools', () => {
    // Mark as unlocked locally for IPC check
    (global as any).__devToolsUnlocked = true;
    // Call the global function to rebuild menu
    if ((global as any).__unlockDevTools) {
      (global as any).__unlockDevTools();
    }
  });

  // Analytics
  ipcMain.handle('analytics:set-opt-out', async (_event, optedOut: boolean) => {
    const { setOptOut } = await import('../lib/analytics');
    setOptOut(optedOut);
  });

  // Shell
  ipcMain.handle('shell:open-external', async (event, url: string) => {
    const win = getWindowFromEvent(event);
    const previewUrl = previewExternalUrl(url);
    const notifyRenderer = (reason: OpenExternalFailureReason) => {
      const payload: OpenExternalFailurePayload = { reason, url: previewUrl };
      win?.webContents.send('shell:open-external-failed', payload);
    };
    const validated = validateExternalUrl(url);

    if (!validated.ok) {
      console.warn(`[shell:open-external] rejected reason=${validated.reason} url=${previewUrl}`);
      notifyRenderer(validated.reason);
      return;
    }

    try {
      await shell.openExternal(validated.url);
    } catch (error) {
      console.error(`[shell:open-external] failed url=${previewUrl}`, error);
      notifyRenderer('open-failed');
    }
  });

  // Clipboard
  ipcMain.handle('clipboard:write', (_event, text: string) => clipboard.writeText(text));
  ipcMain.handle('clipboard:read', () => clipboard.readText());

  // Save file with native dialog
  ipcMain.handle(
    'dialog:save-file',
    async (
      event,
      options: { base64Data: string; filename: string; filters?: { name: string; extensions: string[] }[] }
    ) => {
      const win = getWindowFromEvent(event);
      if (!win) return { success: false };

      // Ensure window is focused before showing dialog (required on macOS)
      if (!win.isFocused()) {
        win.focus();
        await new Promise((resolve) => setTimeout(resolve, 100));
      }

      const result = await dialog.showSaveDialog(win, {
        defaultPath: options.filename,
        filters: options.filters || [
          { name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif'] },
          { name: 'All Files', extensions: ['*'] }
        ]
      });

      if (result.canceled || !result.filePath) return { success: false };

      try {
        const buffer = Buffer.from(options.base64Data, 'base64');
        writeFileSync(result.filePath, buffer);
        return { success: true, filePath: result.filePath };
      } catch (err) {
        console.error('[dialog:save-file] Failed to write file:', err);
        return { success: false };
      }
    }
  );

  // Auth IPC handlers — remote auth removed; stub returns hardcoded local user
  const validateSender = (event: Electron.IpcMainInvokeEvent): boolean => {
    const senderUrl = event.sender.getURL();
    try {
      const parsed = new URL(senderUrl);
      if (parsed.protocol === 'file:') return true;
      const hostname = parsed.hostname.toLowerCase();
      return hostname === 'localhost' || hostname === '127.0.0.1';
    } catch {
      return false;
    }
  };

  ipcMain.handle('auth:get-user', (event) => {
    if (!validateSender(event)) return null;
    return getAuthManager().getUser();
  });

  ipcMain.handle('auth:is-authenticated', (event) => {
    if (!validateSender(event)) return false;
    return getAuthManager().isAuthenticated();
  });

  ipcMain.handle('auth:logout', (event) => {
    if (!validateSender(event)) return;
    // No-op in offline mode — user@local is always "logged in"
  });

  ipcMain.handle('auth:start-flow', (_event) => {
    // No-op — remote login removed
  });

  ipcMain.handle('auth:submit-code', (_event, _code: string) => {
    // No-op — remote login removed
  });

  ipcMain.handle('auth:update-user', (_event, _updates: { name?: string }) => {
    return getAuthManager().getUser();
  });

  ipcMain.handle('auth:get-token', (_event) => {
    return null;
  });

  // Signed fetch — stub returning not-supported (remote calls removed)
  ipcMain.handle('api:signed-fetch', (_event, _url: string) => {
    return { ok: false, status: 410, data: null, error: 'Signed fetch not supported in offline mode' };
  });

  // Stream fetch — stub returning not-supported
  ipcMain.handle('api:stream-fetch', (_event, _streamId: string, _url: string) => {
    return { ok: false, status: 410, error: 'Stream fetch not supported in offline mode' };
  });

  // Register git watcher IPC handlers
  registerGitWatcherIPC();

  // Register VS Code theme scanner IPC handlers
  registerThemeScannerIPC();
}

/**
 * Show login page in a specific window
 */
function showLoginPageInWindow(window: BrowserWindow): void {
  console.log('[Main] Showing login page in window', window.id);

  // In dev mode, login.html is in src/renderer, not out/renderer
  if (process.env.ELECTRON_RENDERER_URL) {
    // Dev mode: load from source directory
    const loginPath = join(app.getAppPath(), 'src/renderer/login.html');
    console.log('[Main] Loading login from:', loginPath);
    window.loadFile(loginPath);
  } else {
    // Production: load from built output
    window.loadFile(join(__dirname, '../renderer/login.html'));
  }
}

/**
 * Show login page in the focused window (or first window)
 */
export function showLoginPage(): void {
  const win = windowManager.getFocused() || windowManager.getAll()[0];
  if (!win) return;
  showLoginPageInWindow(win);
}

// Singleton IPC handler (prevents duplicate handlers on macOS window recreation)
let ipcHandler: ReturnType<typeof createIPCHandler> | null = null;

/**
 * Get the focused window reference
 * Used by tRPC procedures that need window access
 */
export function getWindow(): BrowserWindow | null {
  return windowManager.getFocused();
}

/**
 * Get all windows
 */
export function getAllWindows(): BrowserWindow[] {
  return windowManager.getAll();
}

/**
 * Read window frame preference from settings file (Windows only)
 * Returns true if native frame should be used, false for frameless
 */
function getUseNativeFramePreference(): boolean {
  if (process.platform !== 'win32') return false;

  try {
    const settingsPath = join(app.getPath('userData'), 'window-settings.json');
    if (existsSync(settingsPath)) {
      const settings = JSON.parse(readFileSync(settingsPath, 'utf-8'));
      return settings.useNativeFrame === true;
    }
    return false; // Default: frameless (dark title bar)
  } catch {
    return false;
  }
}

/**
 * Create a new application window
 * @param options Optional settings for the new window
 * @param options.chatId Open this chat in the new window
 * @param options.subChatId Open this sub-chat in the new window
 * @param options.projectId Preselect this project in the new window
 */
export function createWindow(options?: { chatId?: string; subChatId?: string; projectId?: string }): BrowserWindow {
  // Register IPC handlers before creating first window
  registerIpcHandlers();

  // Read Windows frame preference
  const useNativeFrame = getUseNativeFramePreference();

  // Per-platform window icon. Without this, Windows falls back to the exe-embedded
  // icon — which in `bun run dev` is Electron's default logo, not Churro Coder.
  // existsSync guard mirrors the notification-icon pattern below and lets a
  // packaged build fall through to the exe-embedded icon if build/ isn't bundled.
  const iconFile = process.platform === 'win32' ? 'icon.ico' : process.platform === 'darwin' ? 'icon.icns' : 'icon.png';
  const iconPath = join(__dirname, '../../build', iconFile);
  const windowIcon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : undefined;

  const window = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 500, // Allow narrow mobile-like mode
    minHeight: 600,
    show: false,
    title: 'Churro Coder',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#09090b' : '#ffffff',
    ...(windowIcon && { icon: windowIcon }),
    // hiddenInset shows native traffic lights inset in the window
    // hiddenInset hides the native title bar but keeps traffic lights visible
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    trafficLightPosition: process.platform === 'darwin' ? MAC_TRAFFIC_LIGHT_POSITION : undefined,
    // Windows: Use native frame or frameless based on user preference
    ...(process.platform === 'win32' && {
      frame: useNativeFrame,
      autoHideMenuBar: true
    }),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false, // Required for electron-trpc
      webSecurity: true,
      partition: 'persist:main' // Use persistent session for cookies
    }
  });

  // macOS: suppress the native title-bar double-click "zoom" (it resizes the
  // window to fill the screen AND moves it to the corner). This is NOT a maximize
  // and `-webkit-app-region`/`maximizable` don't touch it; it goes through the
  // live-resize path reporting `details.edge: 'right'` — indistinguishable from a
  // real edge-drag by the event alone. The ONLY unambiguous signal is the
  // double-click itself, which only the renderer sees: it calls `notifyTitleBarPress`
  // (preload) on every pointer-down in the title-bar zone, renewing a short guard.
  // While the guard is hot we cancel `will-resize` (the zoom's size change) and the
  // `will-move` the zoom pairs with it. A genuine edge-resize starts on a window
  // edge (no title-bar press → no guard) and a window drag fires only `will-move`
  // with no paired blocked resize, so both keep working.
  if (process.platform === 'darwin') {
    let zoomGuardUntil = 0;
    let preZoomBounds = window.getBounds();
    let movableTimer: ReturnType<typeof setTimeout> | null = null;
    window.webContents.ipc.on('window:titlebar-press', () => {
      zoomGuardUntil = Date.now() + 450;
      preZoomBounds = window.getBounds();
      // 1) Refuse user/AppKit reposition outright for the guard window. The native
      //    zoom's move may be rejected here with no visible jump at all.
      window.setMovable(false);
      if (movableTimer) clearTimeout(movableTimer);
      movableTimer = setTimeout(() => {
        if (!window.isDestroyed()) window.setMovable(true);
        movableTimer = null;
      }, 450);
    });
    // 2) Cancel the zoom's size change (it reports details.edge:'right', same as a
    //    real edge-drag — but a real edge-drag starts off the title bar so no guard
    //    is armed).
    window.on('will-resize', (event) => {
      if (Date.now() < zoomGuardUntil) event.preventDefault();
    });
    // 3) Belt-and-suspenders: the zoom's reposition does NOT fire `will-move`, but
    //    `move`/`moved` DO fire once it lands. If setMovable(false) didn't stop it,
    //    snap straight back to pre-zoom bounds (size is already held by #2).
    const restoreIfGuarded = () => {
      if (Date.now() >= zoomGuardUntil || window.isDestroyed()) return;
      const b = window.getBounds();
      if (b.x !== preZoomBounds.x || b.y !== preZoomBounds.y) {
        window.setBounds(preZoomBounds);
      }
    };
    window.on('move', restoreIfGuarded);
    window.on('moved', restoreIfGuarded);

    // JS-driven window drag: fallback for macOS 27.x where the native
    // `-webkit-app-region: drag` path intermittently stops working. The renderer
    // (lib/js-window-drag.ts) decides when a drag starts/ends and pings while it
    // runs; this only moves the window by the cursor delta. Inactive unless the
    // renderer opts in, so older macOS keeps the native drag.
    const windowId = window.id;
    const dragController = createWindowDragController({
      getCursor: () => screen.getCursorScreenPoint(),
      getPosition: () => {
        const [x, y] = window.getPosition();
        return { x, y };
      },
      setPosition: (x, y) => {
        if (!window.isDestroyed()) window.setPosition(x, y, false);
      },
      log: (msg) => console.log(`${msg} window=${windowId}`)
    });
    window.webContents.ipc.on('window:drag-start', () => dragController.start());
    window.webContents.ipc.on('window:drag-ping', () => dragController.touch());
    window.webContents.ipc.on('window:drag-end', () => dragController.end());
    window.on('closed', () => dragController.end('window-closed'));
    window.on('blur', () => dragController.end('blur'));
  }

  // Register window with manager and get stable ID for localStorage namespacing
  const stableWindowId = windowManager.register(window);
  console.log(
    `[Main] Created window ${window.id} with stable ID "${stableWindowId}" (total: ${windowManager.count()})`
  );

  // Setup tRPC IPC handler (singleton pattern)
  if (ipcHandler) {
    // Reuse existing handler, just attach new window
    ipcHandler.attachWindow(window);
  } else {
    // Create new handler with context
    ipcHandler = createIPCHandler({
      router: createAppRouter(getWindow),
      windows: [window],
      createContext: async () => ({
        getWindow
      })
    });
  }

  // Show window when ready
  window.on('ready-to-show', () => {
    console.log('[Main] Window', window.id, 'ready to show');
    // Start with traffic lights hidden - the renderer will show them
    // after hydration based on the persisted sidebar state
    if (process.platform === 'darwin') {
      window.setWindowButtonVisibility(false);
    }
    window.show();
  });

  // The window-state events below also fire while the window is being closed / the renderer is
  // reloading or being killed (a `blur` on teardown is the common one). `webContents.send` then
  // throws "Render frame was disposed before WebFrameMain could be accessed" (reported to Sentry).
  // The renderer is gone, so there is nobody to notify — drop the send instead of throwing.
  const sendToRenderer = (channel: string, ...args: unknown[]) => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    try {
      window.webContents.send(channel, ...args);
    } catch (err) {
      console.warn(
        `[Main] window=${window.id} send(${channel}) skipped: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  // Emit fullscreen change events and manage traffic lights
  window.on('enter-full-screen', () => {
    // Always show native traffic lights in fullscreen
    if (process.platform === 'darwin') {
      window.setWindowButtonVisibility(true);
    }
    sendToRenderer('window:fullscreen-change', true);
  });
  window.on('leave-full-screen', () => {
    // Don't force traffic lights visible here - the renderer will
    // restore the correct visibility based on sidebar state when
    // it receives the fullscreen-change event
    sendToRenderer('window:fullscreen-change', false);
  });

  // Emit focus change events
  window.on('focus', () => {
    sendToRenderer('window:focus-change', true);
  });
  window.on('blur', () => {
    sendToRenderer('window:focus-change', false);
  });

  // Disable Cmd+R / Ctrl+R to prevent accidental page refresh
  // Cmd+Shift+R / Ctrl+Shift+R is allowed but warns if there are active streams
  window.webContents.on('before-input-event', (event, input) => {
    const isMac = process.platform === 'darwin';
    const modifierKey = isMac ? input.meta : input.control;
    if (modifierKey && input.key.toLowerCase() === 'r') {
      if (!input.shift) {
        // Block Cmd+R entirely
        event.preventDefault();
      } else if (hasActiveClaudeSessions() || hasActiveCodexStreams()) {
        // Cmd+Shift+R with active streams — intercept and confirm
        event.preventDefault();
        dialog
          .showMessageBox(window, {
            type: 'warning',
            buttons: ['Cancel', 'Reload Anyway'],
            defaultId: 0,
            cancelId: 0,
            title: 'Active Sessions',
            message: 'There are active agent sessions running.',
            detail:
              'Reloading will interrupt them. The current progress will be saved. Are you sure you want to reload?'
          })
          .then(({ response }) => {
            if (response === 1) {
              abortAllClaudeSessions();
              abortAllCodexStreams();
              window.webContents.reloadIgnoringCache();
            }
          });
      }
    }
  });

  // Handle external links
  window.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  if (SHOULD_FORWARD_RENDERER_CONSOLE) {
    (window.webContents as unknown as NodeJS.EventEmitter).on('console-message', (...rawArgs: unknown[]) => {
      const second = rawArgs[1];
      let levelNum: number;
      let message: string;
      let sourceUrl: string;
      let lineNumber: number;
      if (second && typeof second === 'object' && 'message' in (second as Record<string, unknown>)) {
        const d = second as { message: string; level: number; sourceUrl?: string; lineNumber?: number };
        levelNum = d.level;
        message = d.message;
        sourceUrl = d.sourceUrl ?? '';
        lineNumber = d.lineNumber ?? 0;
      } else {
        levelNum = (second as number) ?? 1;
        message = (rawArgs[2] as string) ?? '';
        lineNumber = (rawArgs[3] as number) ?? 0;
        sourceUrl = (rawArgs[4] as string) ?? '';
      }
      const levelName = formatConsoleLevel(levelNum);
      const suffix = formatConsoleSuffix(sourceUrl, lineNumber);
      const text = `[RendererConsole] window=${window.id} level=${levelName}${suffix} ${message}`;
      if (levelName === 'error') console.error(text);
      else if (levelName === 'warn') console.warn(text);
      else console.log(text);
    });
  }

  // Prevent window close if there are active streaming sessions
  window.on('close', (event) => {
    // Skip confirmation if app quit was already confirmed by the user
    if (isQuitting) {
      // Still abort sessions gracefully so partial state is saved
      abortAllClaudeSessions();
      abortAllCodexStreams();
      return;
    }

    if (hasActiveClaudeSessions() || hasActiveCodexStreams()) {
      event.preventDefault();
      dialog
        .showMessageBox(window, {
          type: 'warning',
          buttons: ['Cancel', 'Close Anyway'],
          defaultId: 0,
          cancelId: 0,
          title: 'Active Sessions',
          message: 'There are active agent sessions running.',
          detail:
            'Closing this window will interrupt them. The current progress will be saved. Are you sure you want to close?'
        })
        .then(({ response }) => {
          if (response === 1) {
            abortAllClaudeSessions();
            abortAllCodexStreams();
            window.destroy();
          }
        });
    }
  });

  // Handle window close
  window.on('closed', () => {
    console.log(`[Main] Window ${window.id} closed`);
    releaseAllForWindow(window.id);
    // windowManager handles cleanup via 'closed' event listener
  });

  // Load the renderer - check auth first
  const devServerUrl = process.env.ELECTRON_RENDERER_URL;
  const authManager = getAuthManager();

  console.log('[Main] ========== AUTH CHECK ==========');
  console.log('[Main] AuthManager exists:', !!authManager);
  const isAuth = authManager.isAuthenticated();
  console.log('[Main] isAuthenticated():', isAuth);
  const user = authManager.getUser();
  console.log('[Main] getUser():', user ? user.email : 'null');
  console.log('[Main] ================================');

  if (isAuth) {
    console.log('[Main] ✓ User authenticated, loading app');
    // Get stable window ID from manager (assigned during register)
    // "main" for first window, "window-2", "window-3", etc. for additional windows
    const windowId = windowManager.getStableId(window);

    // Build URL params including optional chatId/subChatId
    const buildParams = (params: URLSearchParams) => {
      params.set('windowId', windowId);
      if (options?.chatId) params.set('chatId', options.chatId);
      if (options?.subChatId) params.set('subChatId', options.subChatId);
      if (options?.projectId) params.set('projectId', options.projectId);
    };

    if (devServerUrl) {
      // Pass params via query for dev mode
      const url = new URL(devServerUrl);
      buildParams(url.searchParams);
      window.loadURL(url.toString());
      // Only open devtools for first window in development
      if (!app.isPackaged && windowId === 'main') {
        window.webContents.openDevTools();
      }
    } else {
      // Pass params via hash for production (file:// URLs)
      const hashParams = new URLSearchParams();
      buildParams(hashParams);
      window.loadFile(join(__dirname, '../renderer/index.html'), {
        hash: hashParams.toString()
      });
    }
  } else {
    console.log('[Main] ✗ Not authenticated, showing login page');
    // In dev mode, login.html is in src/renderer
    if (devServerUrl) {
      const loginPath = join(app.getAppPath(), 'src/renderer/login.html');
      window.loadFile(loginPath);
    } else {
      window.loadFile(join(__dirname, '../renderer/login.html'));
    }
  }

  // Log page load - traffic light visibility is managed by the renderer
  window.webContents.on('did-finish-load', () => {
    console.log('[Main] Page finished loading in window', window.id);
  });
  window.webContents.on('did-fail-load', (_event, errorCode, errorDescription) => {
    console.error('[Main] Page failed to load in window', window.id, ':', errorCode, errorDescription);
  });

  return window;
}

/**
 * Create the main application window (alias for createWindow for backwards compatibility)
 */
export function createMainWindow(): BrowserWindow {
  return createWindow();
}
